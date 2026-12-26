# Contributing to Marque

Work from a checkout or the full source archive. If you're reading this in
`node_modules`, see [package and source guides](README.md#package-and-source-guides)
to find the adapters and tests for your version.

## The founding principle

Operators own the whole serving path. Marque has to serve public pages on infrastructure they control, with no Marque account, control plane, database, required CDN or WAF, or telemetry.

Serving, compact-page cache storage and analytics are three independent choices. An operator can swap or turn off any one of them without changing the other two.

## Where code belongs

`core/` decides which requests and responses are eligible and rewrites the HTML. It runs offline on standard Web APIs such as `Request`, `Response` and `ReadableStream`, with no dependencies, `node:*` imports, cache storage, network calls or telemetry.

Markdown lives in `core/` under the same rules. `core/negotiation.mjs` decides whether an `Accept` header prefers Markdown, following RFC 9110 strictly: a missing, malformed or tied header means HTML. It imports nothing, not even another core module, so a small runtime can load it alone. `core/markdown.mjs` converts the page, and returns nothing when in doubt so the reader gets compact HTML. `core/actions.mjs` reads the page's forms from the same token stream. It alone decides which ones a reader can submit, for the Markdown and for `marque check`, and rejects a form with a reason code when in doubt.

Operators can also configure actions: read-only `GET` endpoints on their own site that Marque describes on enrolled pages. Marque never calls them. Keep these rules:

- **Core validates and renders.** `prepareActions` and `previewActions` in `core/actions.mjs` use Web APIs only. An adapter passes the configuration through and never writes its own validator or markup.
- **Keep actions usable after text extraction.** Generate the visible instructions, GET form and Markdown entry from the same declaration. Verify the result against the finished page. The [stock rehearsal](cli/REHEARSE.md) exercises a client that drops forms and cuts the text short. Model runners and test sites belong outside the serving path.
- **Off means unchanged.** With `actions` left out, `undefined` or `[]`, default serving stays exactly as it is. `null` is an error. `marque.response.v1` and `marque.agent_observation.v1` do not change either way.
- **The public origin is explicit.** Require `url` or `siteOrigin` even without Markdown. Never fall back to a private backend origin or the `Host` header.
- **The result is always strictly smaller than the original.** When compact HTML cannot carry the action (`over_budget`, `unsafe_document_structure` and so on), hosts that render per request serve HTML readers the ordinary compact HTML without it, or the original if that is not smaller either, and `optimize()` tells `onActions` why. Builds fail instead, and leave no variant without the action.
- **Markdown with the action may be larger than compact HTML without it.** This applies only per request, when compact HTML cannot carry the action. A reader that prefers Markdown then gets the Markdown that has it whenever that is strictly smaller than the original, as a `markdownByAccept` client does. In every other case, with no action configured or with both formats or neither carrying it, a reader's Markdown must be smaller than both the original and the compact HTML.
- **Markdown never replaces HTML that has more.** When only the Markdown cannot carry the action, a named reader gets the compact HTML that does. A client that qualifies only through `markdownByAccept` never gets compact HTML. It gets smaller Markdown without the action, or the original. On a build-time host it always gets the original, because the build skips that page's Markdown and says why.
- **`onActionDelivery` reports what was added.** `optimize()` and `optimizeHtml()` call `onActionDelivery({ endpoint, format })` once for each configured action in the page they return, in configured order, after a successful rewrite. `endpoint` is the root-relative path exactly as configured. Native forms, duplicates and skipped actions never trigger it, its errors never affect serving, and `onActions` stays as it was.
- **A stored page keeps its own actions.** A page stored without the action must never replace one that has it. In the Vercel adapter, configured paths therefore bypass `marque/cache`. A host that does cache them must put the prepared actions in the cache's `version`, and return what `onActionDelivery` reported as `deliveredActions` from `transform`. The cache checks that list, stores it with the page and returns it on every replay. A page whose list is invalid is served and not stored.
- **Custom converters keep the action.** They must not silently drop or change it on a configured path. Use core there, or verify the actual output.
- **The overlay stays at five modules and `PREBUILT-ACTIONS.md`.** Do not add to `VERCEL_OVERLAY_PACKAGE_FILES` for this.

Agent detection lives in `core/agents.mjs`, separate from delivery. `classifyAgent(request, options)` returns `family`, `kind`, `verification` and `prefersMarkdown`, and says nothing about what to serve. `core/policy.mjs` decides that. Keep these rules:

- **Headers are claims.** `User-Agent`, `Signature`, `Signature-Agent`, `X-Verified-Bot` and every other raw header yield `claimed` at most. `verified` needs trusted evidence from the caller: a `host` identity from the platform, `clientIp` with published `ipRanges`, or a completed signature check.
- **Conflicts identify nobody.** When sources disagree or an identity header is malformed, the family is `null` and both `kind` and `verification` are `unknown`.
- **Doubt serves the original.** Core turns a request down when it has navigation headers, or malformed or conflicting agent evidence. That includes a named reader's request with every option off, for example one that also carries signature headers or names a crawler or browser agent. The one exception is a `User-Agent` with two reader names, which stays eligible as in `0.3.0`. nginx and Caddy cannot run core, so their rules repeat these checks. Keep them in step with `core/agents.mjs` and `core/policy.mjs`.
- **`User-Agent` never proves a browser.** Some real agents send a browser-like one. Core recognizes a page load by its navigation headers: `Sec-Fetch-User`, `Upgrade-Insecure-Requests`, `Sec-Purpose`, `Purpose`, or a `Sec-Fetch-Mode`, `Sec-Fetch-Dest` or `Sec-Fetch-Site` value that a programmatic `fetch()` would not send.
- **Only listed crawlers are excluded.** Core knows the search and training crawlers in `AGENT_FAMILIES` by name. With `markdownByAccept`, any other crawler that prefers Markdown and sends no navigation headers is an unknown client and can get it. Do not write that all crawlers are excluded.
- **Evidence never earns a page.** While serving, it can only turn a request down.
- **`isReader` keeps its three names.** `READER_FAMILIES` holds `ChatGPT-User`, `Claude-User` and `Perplexity-User`. Add a new agent to `core/agents.mjs`, never there.

`cache/` is the place for portable compact-page caching: the HTTP caching policy, an in-memory store, and an optional local cache that stays coherent with a shared store, all on Web APIs. Each shared backend, such as the Redis and Valkey store in `marque/cache/redis`, gets its own opt-in entry point. None of it depends on a host adapter, an analytics module or an npm package; a shared store accepts a client the operator passes in. The Vercel adapter's `cache` option uses these modules. [`cache/README.md`](cache/README.md) documents the store contract and the Redis and Valkey setup, and [`adapters/vercel/CACHE.md`](adapters/vercel/CACHE.md) documents the caching rules. The site's own static and origin caching stays unchanged, and compact responses always carry `Cache-Control: private, no-store` and `User-Agent` in `Vary`.

By default the cache holds compact HTML only. With `markdown: true`, a request that prefers Markdown, as judged by `core/negotiation.mjs`, bypasses it completely. Every entry stored or replayed must be UTF-8 HTML, so a store filled before Markdown was turned on, or shared with a deployment that has it off, never serves one format as the other.

These parts of the cache are opt-in. Keep these rules:

- **One cache holds one format.** `representation: "html"` or `"markdown"` makes a cache store and replay pages of exactly that format, by their declared `Content-Type`. The caller picks the cache for each request, with core's negotiation. A cache never holds both.
- **The stored format changes only for pages that need it.** HTML without actions, from a cache without `representation`, is stored byte for byte as in `0.4.0`. Everything else uses entry format 2, which `0.4.0` ignores.
- **A preloaded page is never served before the origin confirms it.** `exportPreload()` and `importPreload()` work on in-memory caches only. The first use of an imported page takes a `304`, and a purge, `clear()` or a newer answer keeps it out. Treat an artifact as untrusted: check all of it before using any.

`adapters/` connects each kind of host to core. An adapter owns routing, shared-cache isolation and the translation to and from the provider's request and response formats. Eligibility and rewriting logic for every adapter stays in the `core/` modules, which include `core/index.mjs` and the internal helpers alongside it. An adapter may wire in a cache and analytics, but its default serving path runs without Redis, Valkey, Postgres, SQS, SNS or any third-party package. An adapter that builds its pages ahead of time may serve those verified bytes directly. The npm package ships one piece of adapter code, the build-only `marque/vercel/overlay`, limited to an exact list of five files under `adapters/vercel/`. `core/`, `cache/` and `analytics/` never import it.

These adapter options are off by default:

- **`markdown: true`** uses core's negotiation and conversion. Never write a second `Accept` parser, least of all in proxy config. nginx and Caddy serve compact HTML only, and their guide says so. When the option is on, every rewritten response, HTML or Markdown, has both `User-Agent` and `Accept` in `Vary`.
- **`markdownByAccept: true`** extends Markdown to clients that are not named readers. It does nothing without `markdown: true`. Pass it to core, which decides who qualifies. Such a client gets Markdown or the original page, never compact HTML. Listed crawlers, browser agents and page navigations get the original.
- **`observeAgents: true`** lets analytics count more agents. It never changes the page content and never depends on `markdownByAccept`. With it off, only the three readers are counted, even when another client was served Markdown.
- **`getAgentEvidence(request)`** is where an operator supplies trusted evidence. It is synchronous and asked at most once per request. If it throws or returns a promise, there is no evidence and only named readers are served. An adapter verifies nobody by default, and never builds a family from a header the client could have sent.
- **`metrics: true`** reports only what the host can really measure. Take time from a monotonic clock, and record `null`, never `0`, when it did not advance. Take `region` from the runtime's own metadata, never from a request header.

`analytics/` records which version of a page each reader was served. It stays off until an operator configures a destination, and they can replace that destination at any time. If it throws, rejects or times out, the reader still gets the same response. HTTP delivery, durable backends and vendor destinations each get their own opt-in entry point, so a transport nobody uses is never loaded. The durable backends are Redis or Valkey, Postgres (`marque/analytics/postgres`, with the HTTP intake `marque/analytics/ingress`), and AWS SQS with optional SNS fan-out. PostHog (`marque/analytics/posthog`) is a destination.

A `marque.response.v1` event has ten keys, and may carry one more, `metrics`, holding a `marque.metrics.v1` object: `format`, `processingUs`, `region`, `compression`, `compressedBytesBefore` and `compressedBytesAfter`. Unknown values are `null`. With `observeAgents`, it also carries `agent`, a `marque.agent.v1` object, and its own `format`. Events without either stay valid everywhere.

Other observed agents get their own event, `marque.agent_observation.v1`, with `agent` in place of `reader`. In PostHog it is `marque_agent_observation`, personless and with its own `distinct_id`, beside `marque_reader_response`. Never add the two together: reader totals and compact share cover the three named readers only. Neither event ever records raw request headers or private data.

Configured actions have a third event, `marque.action.v1`. It is additive and has its own opt-in, so turning it on changes neither of the other two. Its `stage` is `exposure`, `invocation`, `outcome` or `conversion`. `analytics/schema.mjs` exports `ACTION_EVENT_SCHEMA`, `createActionEvent`, `validateActionEvent` and `canonicalizeActionEvent`, and `analytics/index.mjs` re-exports them and adds `createActionPublisher`, `emitActionEvent`, and `createActionExposureRecorder`. The Cloudflare, Vercel and static Node adapters record exposures with the last one, and AWS uses `createActionPublisher` directly. In PostHog it is `marque_action`, personless and with a separate `distinct_id` per stage, so stages are never joined into a funnel. Keep these rules:

- **Marque displays, the publisher executes.** Marque only shows approved actions, and may emit `exposure`. The publisher runs the endpoint and records `invocation`, `outcome` and `conversion`. Marque never infers them.
- **Actions go by alias.** `action` is a safe alias the publisher maps to the exact configured endpoint path. Without one, emit nothing. Never fall back to the endpoint.
- **Counts stay independent.** Never join stages to a person or to each other, and never present a difference between them as user attribution.
- **No private data.** Raw endpoints, URLs, query parameters, raw headers, user IDs, lead data and any other PII stay out.

Three details are easy to get wrong:

- **Reasons.** The reason list of `marque.response.v1` is closed and unchanged since `0.3.0`. When core turns a named reader down for `navigation_request`, `interactive_agent`, `crawler_not_eligible`, `ambiguous_agent` or `signed_browser_hint`, the event says `request_bypass`. `marque.agent_observation.v1` carries those five as they are, plus `markdown_not_preferred` and `markdown_unavailable`.
- **Conflicting agents are recorded, without a name.** If a request names no reader and its agent signals conflict, such as two crawler names or a named agent contradicted by host or other trusted evidence, `agent` is `{ family: null, kind: "unknown", verification: "unknown" }` with `prefersMarkdown` as sent. Even without Markdown preference it emits one `original` observation with the reason `ambiguous_agent`. A genuinely unidentified client with no conflict and no Markdown preference gives no event.
- **`observeAgents` does not turn on `metrics`.** It gives each event its own `format`, which is `null` for an error and for an original of unknown type. The `metrics` object appears only when an adapter reports serving metrics, and its `format` then repeats the event's.

## Adding an adapter

Put the adapter's JavaScript entrypoint directly inside `adapters/<name>/` and register it in `buildAdapters()` in `integration/analytics-adapters.test.mjs`. The suite finds adapters by that layout and fails until each one is registered. Registration runs yours through every portability and analytics check in the file.

Every adapter follows this checklist.

- Route the exact enrolled paths only.
- Pass browser page loads, listed crawlers, non-`GET` requests, query strings, unsafe headers and ineligible responses through unchanged.
- Send compact pages with `Cache-Control: private, no-store` and `User-Agent` in `Vary`, plus `Accept` when Markdown is on, so shared caches store only the original.
- Leave `markdownByAccept` and `observeAgents` off by default, and emit at most one response or observation event per request. Ordinary browsers emit none.
- Create analytics with `createAnalyticsCollector`, off by default. Pass `waitUntil` along when the host has one, and skip internal subrequests.
- Add the name to `EVENT_ADAPTERS` in `analytics/schema.mjs`, or its events will be labeled `custom`.
- Run `registerAcceptanceSuite` from `integration/acceptance/harness.mjs` in the adapter's own tests if it takes a Web `Request`.
- Add the directory to `CURATED_DIRS` in `scripts/release-source.mjs` so releases include it.

Document setup, caveats and rollback in the adapter's README, and its routes and cache behavior in `integration/ADAPTER_ROUTES.md`.

## Adding an analytics destination

Every destination starts from the events in `analytics/schema.mjs` and stores them in the form that suits the host. If it cannot hold `marque.agent_observation.v1`, it drops those events and its guide says so. The same goes for `marque.action.v1`, which never counts toward reader totals or compact share.

- Callbacks and JSON lines receive the flat event directly.
- Host-native bindings map its fields into their own columns. For Cloudflare Workers Analytics Engine, `toAnalyticsEngineDataPoint` produces ordered index, blob and double columns, and the dataset supplies the timestamp. The columns have fixed positions, so they hold `marque.response.v1` only, without `agent`, `format` or `metrics`. Observations go to a second dataset with columns of its own, through `agentAnalyticsEngine`.
- nginx and Caddy write their own log lines, which `adapters/static/access-log.mjs` normalizes to `marque.response.v1`. It drops lines that name any other agent.

Keep the destination opt-in, and isolate its failures. Thrown errors, rejected promises and timeouts never break or alter the served response. How remote delivery finishes depends on the host.

- **With `waitUntil`** (Cloudflare Workers, Vercel), dispatch delivery through it so the response does not wait.
- **Without `waitUntil`**, a runtime such as AWS Lambda can freeze as soon as the handler returns. Opt-in durable queue delivery awaits the enqueue or publish receipt there, under a short bounded timeout. If the timeout expires or the call fails, it falls open and returns the same response.

Send only the fields in the schema. URLs, query strings, raw `User-Agent` values, cookies, IP addresses, page content and error messages stay out. Reports calculate compact share as `compact / (compact + original)` and count errors separately, so keep the three results distinct.

## Adding a cache store or durable analytics backend

- **No mandatory vendor dependencies.** Marque declares zero runtime npm dependencies, and every default serving path runs without third-party packages. Portable cache and analytics modules accept an injected client, as `marque/analytics/redis` and `marque/analytics/postgres` do, or use standard Web APIs and protocols, as `marque/analytics/ingress` and `marque/analytics/posthog` do.
- **AWS SDK clients load lazily, on the AWS path only.** When no client is injected, `adapters/aws/` and `analytics/aws.mjs` may call `import()` for `@aws-sdk/client-sqs`, `@aws-sdk/client-sns` and `@aws-sdk/client-secrets-manager`, so Lambda can use its preinstalled SDK v3. Never import them statically, and never load them while analytics is off.
- **Database clients stay outside Marque.** `node-redis` and `pg` are optional and belong only in `examples/` or the operator's own code, never as Marque dependencies. The PostHog sink uses `fetch`, not the PostHog SDK.
- **A separate entry point.** Operators import the backend by name. `core/` and the default cache and analytics entry points never import it.
- **The package's adapter files are an exact list.** `VERCEL_OVERLAY_PACKAGE_FILES` in `scripts/release-package.mjs` names the five modules behind `marque/vercel/overlay` and their guide, `PREBUILT-ACTIONS.md`. Keep backends out of the modules, and keep them out of `core/`, `cache/` and `analytics/`.
- **A cache failure falls back to the origin.** If the store is slow, down or returns something invalid, fetch the original page and optimize it as if there were no cache. A store never weakens the `Cache-Control`, `Vary`, nonce or coherence rules.
- **An analytics failure never reaches the reader.** Thrown errors, rejected promises and timeouts are isolated and never break or alter the response. Dispatch through `waitUntil` where the host has it. On a runtime that freezes after returning, such as AWS Lambda, await the enqueue or publish receipt under a short bounded timeout, then fall open.
- **Queue items carry no private data.** Secrets, URLs, cookies and raw `User-Agent` values stay out of queue items, and the `Idempotency-Key` is kept through every retry so that duplicates can be dropped.

`integration/portability-boundaries.test.mjs` checks the import rules. Cover the failure rules in the backend's own tests, with a fake client.

## What the tests prove

`npm test` runs offline, with no live Redis, Valkey, AWS or CDN service. It covers eligibility, rewriting, adapter routing, modeled cache isolation, import boundaries, and identical responses when a destination is swapped or fails. Runtime modules target Node `>=22.0.0`, but run the full suite on a current Node 22 or 24 patch release.

On a busy machine, `npm test -- --test-concurrency=2` limits concurrent test
files in both the checkout and the clean source archive. The release check
still runs the full suite inside the archive.

Live Redis or Valkey clusters, AWS IAM, SQS and SNS permissions, CDN caching, WAF and RUM injection, and hosted SQL queries need a check on a real deployment. In hosting guides, say which behavior you verified live and which you only simulated offline.

| Command | What it checks |
| --- | --- |
| `npm test` | The full offline suite |
| `node --test core/portability.test.mjs analytics/analytics.test.mjs integration/analytics-adapters.test.mjs integration/portability-boundaries.test.mjs` | Portability, import boundaries and analytics independence |
| `npm run test:cache:redis` | The Redis and Valkey cache store on a real local server |
| `npm run test:analytics:redis` | The durable analytics queue, ingress and worker on a real local server |
| `npm run verify:edge` | Cloudflare caching, bypasses and rollback, simulated offline |
| `node adapters/cloudflare/verify.mjs --base-url https://staging.example --phase before` | A Cloudflare staging site before you turn Marque on |

The two Redis and Valkey suites are opt-in and stay outside `npm test`. Set `MARQUE_REDIS_BIN` to a `redis-server` or `valkey-server` binary and `MARQUE_NODE_REDIS_MODULE` to an installed node-redis package. Both have passed on Redis 6, 7 and 8 and Valkey 7 and 9. Run them when you change `cache/redis.mjs`, `analytics/redis.mjs` or the queue tools.
