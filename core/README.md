# Marque core

Marque core is a portable optimizer for approved public HTML pages. When a user-initiated AI retrieval reader (`ChatGPT-User`, `Claude-User`, or `Perplexity-User`) requests an enrolled page, it removes scripts other than JSON-LD, `<style>` blocks, presentation-only inline `style` attributes, stylesheet and preload links, and HTML comments. Text, tables, links, metadata, canonical tags, and JSON-LD stay intact. The opt-in [`markdownByAccept`](#markdown-for-other-clients-markdownbyaccept) option also serves Markdown, never compact HTML, to other clients that ask for it and are not browsers or crawlers. The repository demo measures sample HTML bytes on offline fixtures, and there is no evidence that Marque increases citations.

The runtime is plain ESM JavaScript with zero dependencies and no `node:*` imports. It uses only standard Web APIs (`Request`, `Response`, `Headers`, `URL`, `ReadableStream`, `TextEncoder`, `TextDecoder`, and `performance` only for [`onTimings`](#stage-timings-ontimings)), so it runs unchanged on Node 22+, Cloudflare Workers, Vercel Edge Functions, Bun, and AWS Lambda. It makes no network calls, no AI calls, and no telemetry. The same input always produces the same output.

```js
import { isReader, shouldOptimize, optimize, optimizeHtml, htmlToMarkdown, extractActions, prepareActions, prefersMarkdown } from "marque";
// Equivalent subpath export: "marque/core", or "./core/index.mjs" in a source checkout.

const paths = ["/pricing", "/guides/migration"];
export default {
  async fetch(request) {
    return optimize(request, await fetch(request), paths);
  },
};
```

## Install and packaging

The package is `marque` version `0.6.0`. It sets `"private": true` and is unpublished on public npm registries, so pack it locally from a source checkout and install the tarball offline.

```sh
# in the marque source checkout
npm pack --dry-run                         # inspect included files
npm pack                                   # writes marque-0.6.0.tgz

# in your project
npm install /path/to/marque/marque-0.6.0.tgz
```

The `marque-0.6.0.tgz` tarball ships five things.

- The portable core: `core/*.mjs` (`index`, `reader`, `agents`, `policy`, `optimize`, `html`, `responsive`, `actions`, `markdown`, `negotiation`), excluding tests and `core/scripts/`.
- The optional compact-page cache: `cache/*.mjs` (`index`, `policy`, `memory`, `front`, `redis`), excluding tests, `cache/conformance.mjs` and `cache/redis-live.mjs`, exposed at the `"marque/cache"` subpath. The Redis and Valkey store has its own opt-in subpath, `"marque/cache/redis"`.
- Optional analytics: `analytics/*.mjs`, excluding tests and `analytics/posthog-dashboard.mjs`, exposed at the `"marque/analytics"` subpath. Each delivery, storage or receiving module has its own opt-in subpath: `"marque/analytics/http"`, `"marque/analytics/queue"`, `"marque/analytics/redis"`, `"marque/analytics/aws"`, `"marque/analytics/postgres"`, `"marque/analytics/ingress"` and `"marque/analytics/posthog"`.
- The build-only Vercel overlay: exactly five files under `adapters/vercel/` (`overlay.mjs`, `prebuilt-bundle.mjs`, `prebuilt-runtime.mjs`, `rewrites.mjs`, `contracts.mjs`), exposed at the `"marque/vercel/overlay"` subpath.
- The `marque` CLI includes `check`, `audit`, `rehearse`, `experiment`, `report` and `measure`. The executable is `./cli/check.mjs`. Its helpers ship with it.

The tarball also includes `core/README.md`, `cache/README.md`, `analytics/README.md`, `analytics/QUEUE.md`, `analytics/POSTHOG.md`, `cli/README.md`, `cli/MEASURE.md`, `cli/REHEARSE.md`, `cli/EXPERIMENT.md`, root `README.md`, `CONTRIBUTING.md`, `package.json`, `LICENSE`, and the local host `.svg` icons in `assets/hosts/`, with attribution in `assets/hosts/README.md`.

Tests, store conformance suites and live-service test harnesses stay out. Except for the five Vercel overlay files behind `"marque/vercel/overlay"`, hosting adapters (`adapters/`), integration fixtures and tests (`integration/`), release tooling (`scripts/`, `release/`), and research prototypes (`examples/`) are only in the versioned source distribution and source checkout, so repository paths pointing to those folders do not exist in an installed tarball.

`package.json` maps both `"marque"` and `"marque/core"` strictly to `core/index.mjs`, so either specifier exposes the same 26 portable Web-API exports and never imports `cache/`, `analytics/`, `adapters/`, `cli/`, or `node:*`. The other subpaths load independently:

| Import | File | Provides |
| --- | --- | --- |
| `"marque/cache"` | `cache/index.mjs` | `createCompactHtmlCache`, `createMemoryCacheStore`, `createLayeredCacheStore`. It never loads the Redis store below |
| `"marque/cache/redis"` | `cache/redis.mjs` | `createRedisCacheStore`, a shared store for Redis 6.2+ and Valkey. You supply the client |
| `"marque/analytics"` | `analytics/index.mjs` | The event collector and schema. It never loads any of the opt-in analytics modules below |
| `"marque/analytics/http"` | `analytics/http.mjs` | `createHttpSink` |
| `"marque/analytics/queue"` | `analytics/queue.mjs` | `createQueueSink`, `createQueueWorker`, for any queue driver |
| `"marque/analytics/redis"` | `analytics/redis.mjs` | `createRedisQueue`, a Redis or Valkey Streams driver. You supply the client |
| `"marque/analytics/aws"` | `analytics/aws.mjs` | `createSqsQueue`, `createSnsQueue` and a Lambda batch handler. With your own send callback, the AWS SDK is never loaded |
| `"marque/analytics/postgres"` | `analytics/postgres.mjs` | `createPostgresQueue`, an event log and outbox for Postgres 10+, `createPostgresForwarder`, which delivers its events to a sink, and `createPostgresSchemaSql` and `createPostgresGrantsSql` for setup. You supply the client |
| `"marque/analytics/ingress"` | `analytics/ingress.mjs` | `createAnalyticsIngressHandler` for Web requests and `createNodeIngressHandler` for Node's `(req, res)`. Both receive authenticated events over HTTP and pass them to a durable store you supply |
| `"marque/analytics/posthog"` | `analytics/posthog.mjs` | `createPostHogSink`, which sends events to a PostHog project without the PostHog SDK, plus an optional worker heartbeat |
| `"marque/vercel/overlay"` | `adapters/vercel/overlay.mjs` | `overlayBuildOutput`, which adds Marque to an existing Vercel Build Output folder or removes it, and `buildNativeStaticOutput`, for a static site that Vercel builds itself. Build-time only, and needs Node 22+ |
| `"marque/package.json"` | `package.json` | The package manifest |

The CLI (`marque check`, `marque report` and `marque measure`) is reachable only through the `marque` bin and is not in `exports`. The package has zero runtime dependencies and no native add-ons.

## User-agents

`isReader(userAgent)` matches three exact product tokens, case-insensitively, when each token stands on its own boundary (preceded by start of string, whitespace, `(` or `;`, and followed by `/`, whitespace, `;`, `)` or end of string). Official provider documentation defines each token.

- `ChatGPT-User` ([OpenAI bots](https://developers.openai.com/api/docs/bots))
- `Claude-User` ([Anthropic crawlers](https://support.claude.com/en/articles/8896518-does-anthropic-crawl-data-from-the-web-and-how-can-site-owners-block-the-crawler))
- `Perplexity-User` ([Perplexity crawlers](https://docs.perplexity.ai/docs/resources/perplexity-crawlers))

Provider bots serve distinct roles and do not behave alike. `isReader` matches only the three user-triggered retrieval tokens, and by default Marque serves the original page HTML for every other category.

| Traffic role | Documented tokens and clients | `isReader` and Marque behavior |
| --- | --- | --- |
| User-triggered page retrieval | `ChatGPT-User`, `Claude-User`, `Perplexity-User` | Matches (`true`), eligible public pages may be rewritten |
| Search and indexing crawlers | `OAI-SearchBot`, `Claude-SearchBot`, `PerplexityBot` | Skips (`false`), serves original page HTML |
| Model training crawlers | `GPTBot`, `ClaudeBot` | Skips (`false`), serves original page HTML |
| Ordinary and hosted interactive browsers | Chrome, Safari, Firefox, and Anthropic's hosted browser [`Claude-Agent`](https://support.claude.com/en/articles/18234133-how-do-anthropic-hosted-browsers-identify-themselves-when-they-browse-the-web-on-a-user-s-behalf) | Skips (`false`), serves original page HTML |

Named crawlers, browser agents, and ordinary browser page loads keep the original page with every option on. [`classifyAgent`](#agent-classification-and-verification) names many more agents without changing what any of them is served.

Perplexity classifies `PerplexityBot` strictly as a search and indexing crawler and states it does not crawl for model training. Anthropic documents `Claude-Agent` as a hosted browser that may need JavaScript for interactive tasks, so leaving browser traffic untouched keeps interactive pages working. Look-alike substrings such as `NotChatGPT-User`, `Claude-UserPreview`, `Claude-User-Preview`, `X-ChatGPT-User/1.0`, and `ChatGPT-Users` also return `false`.

A `User-Agent` header is an unverified format hint that any client can send. It proves neither caller identity nor user intent, and grants no access, so keep authentication and access control at your site and enable public pages only. Many AI-assisted tools fetch through ordinary browsers, proxies, or other clients, so Marque makes no claim to detect all AI traffic.

## Agent classification and verification

Two modules answer two different questions.

- `core/reader.mjs` decides who may be served compact HTML. It holds the three readers above and nothing else, and `isReader` is unchanged.
- `core/agents.mjs` names known agents for observation. `classifyAgent(request, options?)` says who appears to be calling and how reliable that is, never what to serve. A family listed here gains no eligibility.

```js
classifyAgent(request);
// { family: "ExaUser", kind: "fetcher", verification: "claimed", prefersMarkdown: true }
```

The result is a frozen object with exactly these four keys. `family` is a member of `AGENT_FAMILIES` or `null`, `kind` a member of `AGENT_KINDS`, `verification` a member of `AGENT_VERIFICATIONS`, and `prefersMarkdown` the result of `prefersMarkdown` for the request's `Accept`. It never contains text from the request, and `classifyAgent` never throws.

| `kind` | Canonical families |
| --- | --- |
| `reader` | `ChatGPT-User`, `Claude-User`, `Perplexity-User` |
| `fetcher` | `Google-GeminiNotebook`, `MistralAI-User`, `ExaUser`, `Shap-User`, `FirecrawlAgent`, `DuckAssistBot`, `Meta-ExternalFetcher` |
| `browser` | `Claude-Agent`, `Google-Agent`, `ChatGPT-Agent` |
| `search` | `OAI-SearchBot`, `Claude-SearchBot`, `PerplexityBot`, `Googlebot`, `Bingbot`, `DuckDuckBot`, `Applebot`, `ExaSearchBot`, `ShapBot` |
| `training` | `GPTBot`, `ClaudeBot`, `CCBot`, `Bytespider`, `Meta-ExternalAgent` |
| `unknown` | None (`family` is `null`) |

User-Agent tokens match case-insensitively on the same boundaries as `isReader`.

- `Google-NotebookLM`, a retired name, maps to the canonical `Google-GeminiNotebook`.
- `ChatGPT-Agent` is OpenAI's signed ChatGPT cloud browser, recognized by `Signature-Agent: "https://chatgpt.com"` or a verified identity. It is not the `ChatGPT-User` reader.
- `FirecrawlAgent` means Firecrawl made the request. The harness that called Firecrawl, such as Hermes, is never inferred.

`Signature-Agent` also names a family when it holds an authority documented for exactly one.

| Authority | Family |
| --- | --- |
| `https://chatgpt.com` | `ChatGPT-Agent` |
| `https://agent.bot.goog` | `Google-Agent` |
| `https://api.firecrawl.dev` | `FirecrawlAgent` |
| `https://shap-user.parallel.ai` | `Shap-User` |
| `https://shapbot.parallel.ai` | `ShapBot` |

`https://crawler.exa.ai` is left out on purpose, because `ExaUser` and `ExaSearchBot` share it and it identifies neither.

### Verification

| `verification` | Meaning |
| --- | --- |
| `verified` | Trusted evidence in `options` confirms the family |
| `claimed` | Only request headers name the family |
| `unknown` | No family, or the signals are malformed or conflict |

**Raw client headers never yield `verified`.** `User-Agent`, `Signature`, `Signature-Input`, `Signature-Agent`, `X-Forwarded-For` and every other header can be sent by anyone. Core does not check signatures or read forwarding headers. A User-Agent never authorizes access.

Verification is opt-in. Core takes the evidence at its word, so pass only what your platform or your own code established, never a value copied from a request header.

| Option | Accepted value | Effect |
| --- | --- | --- |
| `host` | `{ verified: true, family }` | An identity established by the hosting platform. Both keys are required. `{ verified: false, family }` disproves that family and says nothing about any other |
| `clientIp` with `ipRanges` | An IPv4 or IPv6 address string, and published ranges by family in an object or `Map` | Confirms a family that another signal already names |
| `verifiedSignature` | `{ verified: true, family }` or `{ verified: true, signatureAgent }` | The result of a signature check that already ran. `signatureAgent` must be one of the authorities above. `{ verified: false }` means the check failed |
| `verifySignature` | `(request) => result` | The same result from a synchronous callback, which must not consume the request body |

- Each `ipRanges` entry is an array of CIDR strings or the JSON shape providers publish, `{ prefixes: [{ ipv4Prefix }, { ipv6Prefix }] }`. Matching is offline. Prefix length `/0` never matches, malformed entries are skipped, and a list of more than 4,096 entries is refused. Providers share address pools, so an address alone never yields a family.
- `{ verified: false }` from a signature check counts only when the request has a `Signature`, `Signature-Input` or `Signature-Agent` header, or when the other signature option reports a positive result. The family is then `null`, whatever `host` or `ipRanges` say. An unsigned request has no signature to disprove, so there the result creates no evidence and no conflict, and `host` and `ipRanges` verify as usual.
- `verifySignature` must be a plain function that does not rely on `this`. Await an asynchronous check first and pass its result as `verifiedSignature`.

Unsupported evidence is ignored, as if the option were missing. It neither verifies nor disproves anything, and does not hide the other sources.

| Option | Ignored when |
| --- | --- |
| `host` | `verified` is missing or not a boolean, as in `{ family }`, or `family` is missing or not an exact member of `AGENT_FAMILIES`, as in `{ verified: true }` |
| `verifiedSignature`, or the result of `verifySignature` | `verified` is missing or not a boolean, a positive result has neither `family` nor `signatureAgent`, `family` is unknown, `signatureAgent` is unlisted or shared (such as `https://crawler.exa.ai`), or the value is a promise |
| `verifySignature` | It is not a function, is `async`, or throws |
| Any | Reading it throws |

Malformed or conflicting input fails closed to `{ family: null, kind: "unknown", verification: "unknown", prefersMarkdown }`, never a best guess. That covers an oversized or malformed `User-Agent` or `Signature-Agent`, sources or product tokens that name different families, several `Signature-Agent` authorities, a named family the host disproved, a failed signature check on a request with signature headers, and two signature results that contradict each other. `prefersMarkdown` still reflects `Accept`, and is `false` when the headers cannot be read.

## Checking a page before enrolling

Marque transforms raw HTML bytes and executes zero JavaScript or CSS. Before adding a path to your enrolled list, confirm that the raw HTML served before hydration contains every price, limit, and caveat you want a buyer to read.

### SSR and prerendered React versus client-rendered content

- **Server-rendered and prerendered or static React pages work** when prices and caveats are present in the initial HTML. React SSR often inserts `<!-- -->` comment nodes between adjacent expressions (for example `$<!-- -->49<!-- -->/seat/mo`). Removing comments collapses that cleanly to `$49/seat/mo` while stripping hydration chunks, `<script id="__NEXT_DATA__" type="application/json">`, Next.js App Router `self.__next_f.push(...)` payloads, `<style>` blocks, presentation-only inline `style` attributes, and stylesheet links. `<script type="application/ld+json">` stays intact.
- **Client-only SPA shells fall back at runtime.** An empty root like `<div id="root"></div>` with `<noscript>` text returns the original HTML because its visible text is under `minTextLength` (20 characters). Text inside a `hidden` element (unless `hidden="until-found"`), a closed `<dialog>` (no `open` attribute), an inert `<template>`, or `<noscript>` never counts as visible, so a cookie banner or newsletter dialog cannot mask an empty page.
- **Partial app shells fall back at runtime (OPT-02).** Only pages that load a script Marque would remove qualify, so static pages never trip these checks. "Non-chrome text" below means visible text outside `<header>`, `<nav>`, and `<footer>`, and an app mount is an element with `id="root"`, `"__next"`, or `"app"`. Such a page falls back (`html_shell`) when any of these holds.
  - A `<main>` has fewer than `minTextLength` visible characters, and either the non-chrome text is also under `minTextLength` or an app mount is near-empty too.
  - An app mount has fewer than `minTextLength` visible characters and the non-chrome text is also under `minTextLength`.
  - The non-chrome text is a short (under 200 characters) "enable JavaScript" notice.

  A long navbar and footer around `<main><div id="root"></div></main>` plus `__NEXT_DATA__` therefore stays untouched, while a complete page with a short `<main>` heading and real content in sibling `<section>` or `<article>` elements is still optimized.
- **Unresolved streamed React Suspense boundaries fall back at runtime (OPT-03).** When React 18 or 19 flushes a `Loading…` placeholder and sends the resolved block later in `<div hidden id="S:0">` swapped in by `<script>$RC("B:0","S:0")</script>`, removing the script would leave the placeholder in place. Marque falls back (`streamed_suspense`) whenever a removed script calls `$RC`, `$RS`, or `$RX` with a string id that matches a `<template id>` or a hidden element's `id` on the page. Mentions of `$RC(...)` in text, JSON-LD, or kept markup do not count.
- **Some cases remain outside runtime detection.** Marque runs no JavaScript and no CSS cascade, and it keeps no per-page script allowlist, so these need operator preflight checks and route exclusion instead:
  - Mixed SSR/CSR pages. If `<main>` already has at least 20 visible characters (headings, base tiers, copy) while a single add-on price, regional currency, or billing caveat arrives in `useEffect`, Marque rewrites the page and the JS-only fact disappears silently.
  - CSS-hidden prices and caveats. Stripping `<style>` blocks and stylesheet links removes unconditional rules like `.hidden { display: none }`, so retired tiers or monthly/annual prices hidden with unconditional CSS appear side by side in document order. An inline `style` attribute that could affect visibility, such as `style="display:none"`, stays on its element. By default (`pruneResponsiveHidden: true`), Marque prunes elements unambiguously hidden at canonical desktop width (`1440px`) by pure viewport-width `@media` `display: none` rules with simple single selectors (`.class`, `#id`, `tag`) in inline `<style>` blocks, and fails closed on unconditional rules, non-width `@media`, complex selectors, and ambiguous cascades. Pass `pruneResponsiveHidden: false` to disable responsive pruning.
  - Mandatory JavaScript actions. Calculators, configurators, checkout steps, and buttons that only work with script lose that behavior. Ordinary `<a href>` links and `<form action>` submissions keep working.

### Local preview check

Preflight a route with the `marque check` CLI before enrolling it. See [`cli/README.md`](../cli/README.md), which ships next to this file in both the source checkout and the `0.6.0` tarball.

```sh
marque check https://example.com/pricing          # live URL (source checkout: node cli/check.mjs check <url>)
marque check --file dist/pricing.html --public    # local file, simulated public response
```

The CLI runs `core.optimize()`, which applies the same request, response, cache-policy, and HTML rules every adapter runs, then reports the decision, reason, and byte savings. You can assert required facts, links, forms, and tools, and uncertain script or CSS dependencies are flagged for review. A skipped or non-smaller rewrite never counts as a pass. Live URL mode never fakes `public`. File mode bypasses by default until you pass `--public` or explicit `--header` values, and those are labelled in the report as a simulation. All flags, exit codes, privacy guarantees, and runnable examples are in [`cli/README.md`](../cli/README.md).

Avoid `curl -s https://example.com/pricing | grep '$49'`. It gives false positives by matching `"$49"` inside `__NEXT_DATA__` or `self.__next_f.push(...)` scripts and false negatives when React SSR splits text as `$<!-- -->49`. Calling `optimizeHtml()` directly skips every HTTP eligibility check, so use it for static builds, not route preflight.

### If facts are missing from the raw response

- Move pricing, plan limits, and caveats into server-rendered or statically prerendered HTML, and resolve Suspense boundaries before flushing the initial document.
- Replace CSS-hidden price toggles and retired tiers with plain labeled text so every figure makes sense in document order.
- Leave interactive calculators, personalized views, and client-only pages off the enrolled path list.

## API

These 26 exports are stable for adapters.

| Export | Signature | Notes |
| --- | --- | --- |
| `isReader` | `(userAgent: unknown) => boolean` | Synchronous. Returns `true` only for `ChatGPT-User`, `Claude-User`, or `Perplexity-User`, case-insensitive on a token boundary. |
| `shouldOptimize` | `(request: Request, paths: string[], options?) => boolean` | Synchronous. Checks only the request side and never throws. Without `options`, only the three readers qualify. |
| `inspectRequestDelivery` | `(request: Request, paths: string[], options?) => { ok, mode, allowCompactHtml, allowMarkdown, reason }` | Synchronous. The same checks, with [what may be served](#delivery-policy-inspectrequestdelivery) and why not. Returns a frozen object and never throws. |
| `DELIVERY_MODES` | `readonly string[]` | Frozen `["none", "reader", "markdown_only"]`. |
| `optimize` | `(request, response, paths, options?) => Promise<Response>` | Returns either a rewritten `Response` or the original `response` object, unread. |
| `optimizeHtml` | `(html: string, options?) => string` | Synchronous string transform for static builds. Returns `html` unchanged when it does not transform. |
| `htmlToMarkdown` | `(html: string, options?) => string \| null` | Synchronous. Converts a page, compact or original, to Markdown. Returns `null` when it cannot convert without losing content, and never throws. |
| `extractActions` | `(html: string, options?) => { actions, rejected, reason }` | Synchronous. Lists the forms a reader can submit without JavaScript, and why the others were rejected. Never throws. See [Actions](#actions-extractactions). |
| `prepareActions` | `(config?: object[], options?) => { version, actions, paths }` | Synchronous. Checks and freezes a list of [declared actions](#declared-actions-actions). Throws a `TypeError` that never repeats a configured value. |
| `previewActions` | `(actions, path: string, options) => { ok, reason, path, url, actions, html, markdown, htmlBytes, markdownBytes }` | Synchronous. Shows what a page's declared actions add in each format. Never throws. |
| `prefersMarkdown` | `(acceptHeader: unknown) => boolean` | Synchronous. Returns `true` only when an `Accept` value prefers `text/markdown` to HTML. Never throws. |
| `DEFAULT_MAX_BYTES` | `2097152` | Default 2 MiB input size cap. |
| `READER_PATTERN_SOURCE` | `string` | Exact RegExp source `(?:^\|[\s(;])(?:ChatGPT-User\|Claude-User\|Perplexity-User)(?=\/\|[\s;)]\|$)`. |
| `READER_PATTERN_FLAGS` | `"i"` | Case-insensitive and non-global, so `.test()` keeps no `lastIndex` state. |
| `UNSAFE_REQUEST_HEADERS` | `readonly string[]` | Frozen array of 23 lowercase request header names that disable the rewrite. |
| `classifyAgent` | `(request: Request, options?) => { family, kind, verification, prefersMarkdown }` | Synchronous. [Names the calling agent](#agent-classification-and-verification). Returns a frozen object of closed values and never throws. |
| `AGENT_FAMILIES` | `readonly string[]` | Frozen array of the 27 canonical family names, grouped by kind. |
| `AGENT_KINDS` | `readonly string[]` | Frozen `["reader", "fetcher", "browser", "search", "training", "unknown"]`. |
| `AGENT_VERIFICATIONS` | `readonly string[]` | Frozen `["verified", "claimed", "unknown"]`. |
| `AGENT_PATTERN_SOURCE` | `string` | RegExp source matching every family token and the alias `Google-NotebookLM`, on the same boundaries as `READER_PATTERN_SOURCE`. |
| `AGENT_PATTERN_FLAGS` | `"i"` | Case-insensitive and non-global. |
| `isValidAgentFamily` | `(value: unknown) => boolean` | `true` for an exact member of `AGENT_FAMILIES`. Aliases and other casings are `false`. |
| `isValidAgentKind` | `(value: unknown) => boolean` | `true` for a member of `AGENT_KINDS`. |
| `isValidAgentVerification` | `(value: unknown) => boolean` | `true` for a member of `AGENT_VERIFICATIONS`. |
| `isValidAgentClassification` | `(value: unknown) => boolean` | `true` for a plain object with exactly the four classification keys and consistent values: a `null` family with `unknown` kind and verification, or a known family with its own kind and `verified` or `claimed`. Never throws. |
| `agentKindForFamily` | `(family: unknown) => string \| null` | The kind of a canonical family, or `null` for anything else. |

`isReader` builds its RegExp directly from `READER_PATTERN_SOURCE` and `READER_PATTERN_FLAGS`. `AGENT_PATTERN_SOURCE` is generated from the same registry `classifyAgent` uses. Both patterns use ES5 syntax only (a lookahead with no lookbehind, named groups, `\p{...}`, or `u`/`s` flags), so runtimes such as CloudFront Functions (`cloudfront-js-2.0`) can inline them verbatim at build time.

`options` accepts `{ maxBytes?: number, minTextLength?: number }` on `optimize`, `optimizeHtml` and `htmlToMarkdown`. `optimize` also accepts `markdown?: boolean`, `markdownForReaders?: boolean`, `markdownByAccept?: boolean`, `url?: string | URL | null`, `onDecision?: (decision) => void`, `onProcessingStart?: () => void`, `onTimings?: ({ compactUs, cssUs, actionsUs, markdownUs }) => void` and `onOriginalHtml?: (html) => void`. All three accept `actions`, the [declared actions](#declared-actions-actions), with `url`. `optimize` and `optimizeHtml` report on them through `onActions`, `onActionDelivery?: ({ endpoint, format }) => void` and [`onActionText?: ({ text, bytes, format }) => void`](#keep-a-lookup-through-a-page-summary). Both `optimizeHtml` and `htmlToMarkdown` accept the page's `path`. `htmlToMarkdown` also accepts `url`, the page's own URL, which resolves relative links and is named as the source, and `originalHtml` and `allowedOrigins`, which decide the [actions](#actions-extractactions) it lists. `extractActions` accepts `url`, `allowedOrigins` and `maxBytes`. Any `maxBytes` or `minTextLength` other than a positive safe integer falls back to the defaults of 2 MiB and 20 visible characters. `optimize` forwards only `maxBytes` and `minTextLength` to the HTML transform, so other keys (including the internal `onToken` and `onSpan` observers) are ignored.

`shouldOptimize`, `inspectRequestDelivery` and `optimize` share the request options `markdown`, `markdownForReaders`, `markdownByAccept`, `host`, `verifiedSignature` and `verifySignature`. The last three are [defensive only](#evidence-while-serving). `classifyAgent` accepts `host`, `clientIp`, `ipRanges`, `verifiedSignature` and `verifySignature`.

### Serving Markdown (`markdown`)

`optimize` serves compact HTML by default and ignores `Accept`. Pass `markdown: true` (exactly `true`) to let an eligible reader ask for Markdown instead.

```js
optimize(request, await fetch(request), paths, { markdown: true });
```

Every request, response, and HTML check still runs first, so this option alone never makes another client or page eligible. `optimize` then returns `text/markdown; charset=utf-8` when all of these hold.

- `prefersMarkdown(request.headers.get("accept"))` is `true`. `text/markdown` must be named with `q` above 0. It must beat an explicit `text/html`, and it wins a tie with `text/*` or `*/*`. A missing or malformed `Accept`, or one with only wildcards, gets HTML.
- The page converts without losing content.
- The Markdown is smaller in bytes than both the original page and the compact HTML. If only the Markdown can carry [declared actions](#declared-actions-actions), it just has to be smaller than the original.

Otherwise the reader gets the compact HTML, or the original response if there was nothing to remove. A page with nothing to remove can still be served as smaller Markdown.

### Markdown directly for named readers (`markdownForReaders`)

Pass `markdownForReaders: true` alongside `markdown: true` to serve Markdown directly to the three named readers (`ChatGPT-User`, `Claude-User`, `Perplexity-User`) even when they send `Accept: text/html...`, `Accept: */*`, or no `Accept` header.

```js
optimize(request, await fetch(request), paths, { markdown: true, markdownForReaders: true });
```

- Strictly off by default and does nothing without `markdown: true`.
- Applies only when `delivery.mode === "reader"` (the three named readers after all reader-conflict, navigation, cookie, and safety checks). Never applies to browsers, crawlers, or `markdownByAccept` clients, which still strictly require `prefersMarkdown(accept)`.
- Respects explicit Markdown refusal under RFC 9110: if `Accept` sets `text/markdown;q=0` (or `text/*;q=0` / `*/*;q=0` without a positive `text/markdown`), or is malformed, the reader falls back to compact HTML.
- Uses the exact same conversion, size, action, fallback, and `Vary: Accept, User-Agent` rules as `prefersMarkdown`.

Some markup needs a decision:

- A number raised right after a price, such as `$23<sup>99</sup>`, may be cents or a note, so the page is not converted. The exception is a single digit whose note the page writes out itself, in a line that starts with the same superscript: `$49<sup>1</sup>` becomes `$49[1]`. The notes must count up from 1.
  The number also stays unconverted if it could be a power (`$12/meter<sup>2</sup>`), a fraction, part of a longer number, or the 9 of a fuel price (`$3.45<sup>9</sup>`).
- Visible `<button>` text stays in place, including prices, table labels and FAQ questions. The converter checks numeric labels, currency symbols and questions separately. If conversion loses one, the reader gets HTML. Button behavior and input values are not copied into the prose.
- An `<svg>` is read only with `role="img"` and a name. Without the role, its `aria-label` or `<title>` is used only in a table cell that would otherwise be empty, and not when icons in the cell have different names. Icons in lists and paragraphs need `role="img"`, or text beside them, to say "Not included".
- A heading's permalink is left out: a link to an element around it that shows only `#`, `¶`, `§` or nothing.
- Line numbers are left out when a table's only row has them in the cell right before the code, one for each line. They must start at 1, or be in a cell with a class such as `gutter` or `linenos`. Other numbers beside code stay, as they may be its output.

Markdown names the page's URL as its source and resolves relative links against it. That URL is `request.url` unless you pass `options.url`. If your adapter's request points at a private origin host, pass the public page URL, or `null` to leave out the `Source:` line and keep links root-relative (`/guides/migration`). An invalid `url` acts like `null` and never falls back to `request.url`.

### Actions (`extractActions`)

Marque lists the page's own usable `GET` forms in an `## Actions` section at the end of the Markdown. [Declared actions](#declared-actions-actions) usually get a separate section [before the page's text](#where-they-go). Each entry gives the endpoint, a query template where needed and a table of parameters with their types, defaults and exact allowed values. If the sections make the Markdown larger than the compact HTML with the same actions, the reader gets HTML.

When a visible form can't be listed as an action, Markdown names it in a notice and links back to the public HTML page. Without a public URL the notice gives directions without a link. Unnamed forms get a number. The notice never publishes the rejected endpoint or input values. A reader should open the original page to use the form.

`extractActions(html, { url, allowedOrigins })` returns the same data. Its optional `onEntry(action, { start, end, baseEnd })` callback runs for each action in document order. Use `html.slice(start, end)` to get the form. An unclosed form or a control outside it gives `end: null`. If a later `<base>` tag changes the endpoint, `baseEnd` tells you how far to read to resolve it. All three offsets use UTF-16 code units. The [CLI](../cli/README.md#how-early-an-action-is-complete) reports UTF-8 bytes.

Read the forms from the original page. `optimizeHtml` removes the `<style>` elements that hide a form, and elements that share its `id`. `optimize` takes care of this. When you convert compact HTML yourself, pass the page it came from: `htmlToMarkdown(optimizeHtml(html), { url, originalHtml: html })`.

A form is an action only when all of these hold. Any doubt puts it in `rejected` with a `reason` code instead.

- It is visible, has an explicit `action`, uses `GET`, and has a visible, enabled native submit control. `type="button"` does not count.
- No CSS in the page hides it, inline or in a `<style>` element. A rule that only might hide it, such as one in a media query or with a descendant selector, rejects it as `form_visibility_unclear`. External stylesheets are not read.
- The endpoint is `https:` on the page's own origin, or on one listed in `allowedOrigins`. `http:` works only on the origin of a page on `localhost`, `127.0.0.1` or `[::1]`. Without `url`, only root-relative actions are accepted. A relative `action` resolves against the page's first `<base href>`, as in a browser. That includes one in a hidden element or in the fallback content of `<canvas>`, `<object>`, `<audio>`, `<video>` or `<map>`, but not one in `<template>`, `<noscript>`, `<svg>` or `<math>`.
- No field is a password or file, or has a name that suggests a token, session or other credential.
- No submit control overrides the form (`formaction`, `formmethod`, `formenctype`, `formtarget`), and every control's owner and meaning is clear. An `id` that any other element shares, or a character reference core does not know, makes them unclear.
- Every required control can be filled in, and one table can say what is required. A required checkbox that shares its name with others, for example, rejects the form as `ambiguous_required`.

As in a browser, submitting a `GET` form replaces any query in its `action`, so `endpoint` never has one. In `uriTemplate`, hidden fields appear with their fixed values, each as often as the form has them, and a repeated field is an RFC 6570 expression such as `{&tags*}`. A text field that several controls share says how many there are, as `count` and as `text, repeated 3 times`. A hidden control with no value, often a trap for bots, is left out.

### Declared actions (`actions`)

Some pages offer an action only through script, such as an availability check whose `<form>` has no `action`. If the server answers a plain `GET` request with the same result, you can declare that action. Marque then adds it to the rewritten page, as an ordinary form in compact HTML and as an entry of `## Actions` in Markdown. Both have the same endpoint, fields and allowed values. Nobody who gets the original page sees it. Without `actions`, or with `null`, nothing changes.

```js
import { optimize, prepareActions } from "marque";

const paths = ["/products"];
const actions = prepareActions([{
  path: "/products",
  title: "Check availability",
  endpoint: "/api/availability",
  fields: [
    { name: "sku", label: "Product", type: "select", required: true, options: [{ value: "desk", label: "Desk" }, { value: "chair", label: "Chair" }] },
    { name: "store", label: "Store", type: "select", required: true, options: [{ value: "north", label: "North" }, { value: "south", label: "South" }] },
  ],
}], { paths });

optimize(request, await fetch(request), paths, { actions, url: "https://example.com/products" });
```

Declare only read-only `GET` endpoints that are public. Marque checks how an action is described, not what its endpoint does, and never calls it.

#### Configuration

The list is plain JSON. Unknown keys, getters, class instances and values of another type are errors.

| Key of an action | Value |
| --- | --- |
| `path` | Required. The exact path of the page, without a query, percent-encoding or dot segments |
| `title` | Required. 1 to 120 characters |
| `description` | 1 to 300 characters |
| `endpoint` | Required. A path on the same site, of letters, digits, `.`, `_`, `~`, `-` and `/`. No host, query, percent-encoding or dot segments |
| `fields` | Required. 1 to 20 fields with different names |
| `submit` | The button's text, 1 to 80 characters. `"Submit"` by default |

Every field has a `name` (a letter, then up to 63 letters, digits, `_` or `-`), a `label` (1 to 120 characters), a `type` and optionally `required`. A name that suggests a credential or token is an error, by the same rule as for [the page's own forms](#actions-extractactions). For declared actions, `prepareActions` also refuses names that plainly ask for contact details, such as `email`, `ownerEmail`, `phone` or `mobile`. Names such as `emailSeats` are allowed, and so is `"email"` as the value of an option.

**Never collect personal data through a declared action.** The query string of a `GET` request is public: servers, CDNs, proxies, browsers and agents log it. Do not ask for personal identifiers or contact details in any form, including `number` fields, `select` choices and defaults. The check of names catches only obvious mistakes, so this remains your responsibility.

| `type` | Other keys |
| --- | --- |
| `"select"` | `options`, 1 to 50 of `{ value, label }` with different values, and `default`, one of those values |
| `"number"` | `min`, `max`, `step` and `default`, all numbers. With `min`, the default must be a whole number of steps above it, as browsers require. Without `step` the steps are 1 |
| `"checkbox"` | `value`, `"true"` by default, and `checked`, `false` by default |

There is no other type, so free text, hidden values, passwords and files cannot be declared. A list may have 64 actions, 8 for one path, 100 options in one action, and 64 KiB in all as JSON. Paths and endpoints have up to 255 characters. No text may have control or bidirectional characters.

An endpoint may not be the path of a page with actions. Pass `{ paths }`, your enrolled paths, to also refuse actions for pages that are not enrolled and endpoints that are. `prepareActions` accepts its own result, and with `paths` checks it again. Its `actions` are always written in the same way by `JSON.stringify`, so they can be embedded in a build or be part of a cache key.

`prepareActions(undefined)` and `prepareActions([])` return an empty configuration, and `prepareActions(null)` throws. The serving functions also accept a plain list, but then check it on every call, and an invalid one is only reported as `invalid_actions`. Prepare the list at startup or build time, so that a mistake stops the deployment.

`previewActions(actions, path, { url })` returns the actions as they are written in each format, with their size in bytes. In Markdown, the [lines around the sections](#where-they-go) are not included.

#### When they are added

- `url` is the page's public address, and you must state it: Marque never takes it from the request. It must be `https:`, or `http:` on `localhost`, `127.0.0.1` or `[::1]`, without credentials, and its path must be the page's.
- An action whose endpoint is already used by a visible form on the page is left out, even if that form is not one a reader can submit. A form without an `action`, driven by script, does not count. The page's own forms are never changed, and [all their checks](#actions-extractactions) still apply.
- If the end of the page is hidden, inside an open form, table, link or list, or otherwise unclear, the page's structure is in doubt, and compact HTML goes without the actions. That holds even though the form goes [at the start](#where-they-go).
- If the page's `<base href>` would move an endpoint, or cannot be read exactly, neither format gets the actions. It is found by [the same rule](#actions-extractactions) as for the page's own forms.
- The same goes, with `unsafe_document_base`, if the first `<base href>` is in a `<select>`, or in HTML content inside `<svg>` or `<math>` such as `<foreignObject>`, even if it is harmless: parsers disagree on whether it counts. This affects declared actions only, not the page's own forms or pages without `actions`.
- Marque reads back the finished HTML to check each added form and its visible instructions against the declaration. Both count toward the size limit.
- On a page declared as `us-ascii`, other characters are written as character references.
- The page must still be smaller than the original. If it is not, a reader gets the usual compact HTML without the actions. A page with nothing to remove is not changed.
- When both formats can carry the actions, or neither can, a reader's Markdown must be smaller than the compact HTML, as always. When only the Markdown can, a reader that prefers Markdown gets it as long as it is smaller than the original, even if the compact HTML without the actions is smaller still. A reader never gets Markdown without the actions when the compact HTML has them. Other clients get the Markdown without them when there is no room.

#### Where they go

Some readers fetch only the start of a page. Marque puts declared actions there automatically. Use [`marque check`](../cli/README.md#how-early-an-action-is-complete) to see whether a whole action fits in the first 4, 8 or 16 KiB.

**Compact HTML** puts the form right after `<body>`, ahead of navigation. If the page omits `<body>`, the form can go before an opening block such as `<main>`, `<div>`, `<nav>` or `<h1>`. The retained `<head>` still comes first, so long JSON-LD can push the form beyond a reader's cutoff.

Some clients extract prose and discard the form. Marque writes a paragraph outside each added form. It gives the GET path, field names, choices, required fields, bounds and defaults, followed by the [full address](#the-full-address) when there is room. Marque looks for the first paragraph of the main text, preferring a `<main>` or `role="main"` region and then the block containing most of the prose. A navigation menu or aside can disappear during extraction.

When placement at the start is unsafe, Marque tries the end of `<main>` or the page. Examples include an unclosed element in `<noscript>` or a late `<meta charset>` or `<meta http-equiv>`. If Marque can't place and verify both the form and its instructions it leaves out the addition.

**Markdown** puts the `## Actions` section below the `Source` and `Canonical` lines and any short title or opening `<h1>`. A heading longer than 300 characters, including its `# `, follows the actions. The lines `<!-- Start of actions -->` and `<!-- End of actions -->` wrap the section and separate it from the page's text.

The page's own forms keep their positions in HTML. In Markdown they go at the end so a large list of choices cannot bury the page text. On pages with both kinds of action, `<!-- Forms on this page -->` identifies the last `## Actions` section.

If the extra markers alone would exceed the size limits, Marque uses one section at the end, with declared actions first. Pages without added actions keep their existing layout.

When you convert compact HTML yourself, pass the same `actions` and `url`: `htmlToMarkdown(compactHtml, { url, originalHtml, actions })`. If `compactHtml` already has the added forms, they are recognized and not repeated as text. The `data-marque-actions` attribute alone proves nothing. Only markup that is byte for byte what Marque writes for this configuration is recognized, and never what the original page already had.

#### The full address

The address uses the publisher's origin from `url` and shows what each field takes. A client summarizing a page can keep the address and drop the list beside it. Including the choices in the address gives the model another way to find them.

`previewActions` shows the longest version. For an actual page, Marque tries that version first. If the result would be too large, Marque shortens the explanation around the address, then falls back to the GET path and field instructions alone. Every version keeps all the controls, choices, bounds and defaults. If even the shortest version won't fit, `onActions` reports `over_budget`. Use `marque check --preview` to inspect what fits on your page.

| In the address | Meaning |
| --- | --- |
| `size={s\|m}` | One of these values, encoded for a URL |
| `size=s` | The only value |
| `seats={1..30}`, `{1..}`, `{..30}`, `{number}` | A number with these bounds. Steps are only in the sentence |
| `state={state}` | The values would take more than 200 characters here, so they are only in the sentence |
| `[&gift=yes]` | Optional. Without anything in brackets, the address has just the required fields |

#### Reporting (`onActions`)

When `options.onActions` is a function, `optimize` and `optimizeHtml` call it exactly once per call, synchronously, before returning. `onDecision` is unchanged, and its byte counts are those of the page served. The snapshot has only codes and counts. Errors in the callback never affect serving.

```js
{ status: "applied" | "skipped" | "none", reason: string, format: "html" | "markdown" | null,
  configured: number, applied: number, skippedDuplicate: number, bytesAdded: number | null }
```

`configured` counts the actions declared for the page. It is 0 when Marque stopped before looking at them.

| `status` | `reason` |
| --- | --- |
| `applied` | `applied` when all were added, `applied_partial` when the page's own forms already covered some |
| `none` | `not_configured`, `no_actions_for_path` |
| `skipped` (nothing rewritten) | `request_bypass`, `response_bypass`, `page_fallback`, `no_change` |
| `skipped` (configuration) | `invalid_actions`, `invalid_path`, `missing_public_url`, `invalid_public_url`, `url_path_mismatch` |
| `skipped` (page) | `duplicate_native_action`, `action_limit_exceeded` (more than 32 with the page's own), `unsafe_document_base`, `unsafe_document_structure`, `over_budget` |

`onActions` never says which actions were added. For that, pass `options.onActionDelivery`. When it is a function, `optimize` and `optimizeHtml` call it synchronously once for each declared action that the returned page has, in configured order, after `onDecision` and `onActions`. It works without either of those, and changes nothing about them.

```js
{ endpoint: string, format: "html" | "markdown" }
```

- `endpoint` is the root-relative path exactly as configured, such as `/api/availability`. It has no origin, query or fragment, and never comes from the request or from a form on the page.
- `format` is that of the page served: `"html"` for compact HTML, also without `markdown: true`, and always for `optimizeHtml`.
- It is not called for the page's own forms, for an action left to one of them, or for one that did not fit or was left out for any other reason. When the original page is returned, it is never called.
- Each call gets a new object. A callback that throws, or returns a promise that rejects, affects neither serving nor the calls for the other actions. Values other than a function are ignored.

#### Keep a lookup through a page summary

If you control the reader, give the assistant a separate field for lookups.
A summary like “check availability at a nearby store” can lose the endpoint,
the parameter names and the store codes. `onActionText` gives you all three
from **the response Marque actually served**.

```js
import { optimize, prepareActions } from "marque";

export function createPageReader(siteOrigin, paths, declarations) {
  const actions = prepareActions(declarations, { paths });
  return async function readPage(request, response, maxActionBytes = 4096) {
    const url = new URL(request.url);
    if (url.origin !== siteOrigin) return { response, actionText: "" };

    let actionText = "";
    const page = await optimize(request, response, paths, {
      url, actions,
      onActionText({ text, bytes }) {
        if (bytes <= maxActionBytes) actionText = text;
      },
    });
    return { response: page, actionText };
  };
}
```

Call `createPageReader("https://shop.example", ["/products"], declarations)`
once with your configured public origin. Pass the reader's public request
and its origin response to the returned function. Marque needs an explicit
`url` to add declared actions in either format. Apply your usual access
checks before sharing anything. Summarize the page and return
`{ summary, actionText }` as tool data. Keep the action field out of the
summarizer. The example reserves up to 4 KiB and omits the whole section
if it won't fit. Cutting it mid-table could lose a choice or restriction.

Both `optimize` and `optimizeHtml` call `onActionText({ text, bytes, format })`
synchronously once when they add at least one action, after any
`onActionDelivery` calls. `text` is a complete Markdown actions section
in configured order. `bytes` is its UTF-8 length. `format` describes the
served page (`"html"` or `"markdown"`). An error or a rejected promise from
the callback leaves the page unchanged. The text can contain public URLs
and option values. Keep it out of analytics.

The callback omits native forms, duplicate declarations and actions that
didn't fit. It cannot change another tool's summary. A lookup is never
permission to send a request on the buyer's behalf. Record what the assistant
received after any size limits or caching. Use
[`showBy` in a replay](../cli/REHEARSE.md#locate-a-missing-step) to check
whether the address reached the assistant on the first read.
To test the effect, [compare paired sessions](../cli/EXPERIMENT.md) with
and without the separate field. Use the same summary and size limit for
both, and check that the next lookup selects the right option.

### Markdown for other clients (`markdownByAccept`)

Pass `markdownByAccept: true` as well to extend Markdown to clients that are not one of the three readers. Both options must be exactly `true`. Without `markdown: true` it does nothing, and by default only the readers are served.

```js
optimize(request, await fetch(request), paths, { markdown: true, markdownByAccept: true });
```

Any client qualifies, named or not, when the request passes every other request check, `prefersMarkdown` is `true` for its `Accept`, and none of these exclusions applies. They are checked in this order.

| `reason` | The request |
| --- | --- |
| `markdown_not_preferred` | Does not prefer `text/markdown` in `Accept`. Ordinary browsers stop here |
| `interactive_agent` | Names a `browser` family |
| `crawler_not_eligible` | Names a `search` or `training` family |
| `ambiguous_agent` | Has a malformed `User-Agent` or `Signature-Agent`, or identity signals that conflict or were disproved |
| `signed_browser_hint` | Has a `Signature`, `Signature-Input` or `Signature-Agent` header, and `Signature-Agent` does not name a `fetcher` authority. A signed `ExaUser` request lands here, because Exa's authority is shared |
| `navigation_request` | Looks like a browser loading a page: `Sec-Fetch-Mode`, `Sec-Fetch-Dest` or `Sec-Fetch-Site` has a value a programmatic `fetch()` would not send, or `Sec-Fetch-User`, `Upgrade-Insecure-Requests`, `Sec-Purpose` or `Purpose` is present |

These clients never receive compact HTML. If the page cannot be converted (`fallback` / `markdown_unavailable`), or the Markdown is not smaller than the original (`unchanged` / `no_change`), they get the original response unread.

### Delivery policy (`inspectRequestDelivery`)

`inspectRequestDelivery(request, paths, options?)` is the one request-side decision behind `shouldOptimize` and `optimize`. Adapters share it instead of repeating the rules. It returns a frozen object with exactly five keys, and `reason` is `null` when `ok` is `true`.

| `mode` | `ok` | `allowCompactHtml` | `allowMarkdown` | Client gets |
| --- | --- | --- | --- | --- |
| `"reader"` | `true` | `true` | `true` with `markdown: true` | Compact HTML, or Markdown when enabled and preferred |
| `"markdown_only"` | `true` | `false` | `true` | Markdown or the original page |
| `"none"` | `false` | `false` | `false` | The original page, with a request `bypass` reason |

The mode is an upper limit. Response and HTML checks still follow. `shouldOptimize` returns `true` for both `"reader"` and `"markdown_only"`, so an adapter that needs to tell them apart must read `mode`.

**Reader conflicts.** The three readers keep their defaults, but a request that names a reader and also carries a contradicting sign keeps the original page. These guards apply with every option off, in this order.

| `reason` | Alongside the reader token |
| --- | --- |
| `ambiguous_agent` | A malformed `User-Agent` or `Signature-Agent` |
| `interactive_agent` | A `browser` family |
| `crawler_not_eligible` | A `search` or `training` family |
| `signed_browser_hint` | Any other `Signature`, `Signature-Input` or `Signature-Agent` header |
| `ambiguous_agent` | A `fetcher` family |
| `ambiguous_agent` | Trusted evidence that disproves the claim: `host: { verified: false, family }` naming a reader in the `User-Agent`, or `verifiedSignature` and `verifySignature` results that contradict each other |
| `navigation_request` | The browser navigation signs described above |

Two readers in one `User-Agent` are still served as a reader, although `classifyAgent` returns a `null` family for them. If the host disproves either one, the request is refused.

#### Evidence while serving

Nothing is verified on the serving path by default, and `clientIp` and `ipRanges` are never evaluated there. `inspectRequestDelivery`, `requestEligibility`, `shouldOptimize` and `optimize` accept `host`, `verifiedSignature` and `verifySignature` purely as a defense, so that an interactive agent or crawler that the headers do not reveal, or a reader whose claim is disproved, keeps its original page. Evidence can only turn a request down, never make one eligible. It never moves a client into `"reader"` mode, even when it names a reader family. `verifySignature` is not called for a request that an earlier check already refused.

These leave the decision as it was without evidence:

- `{ verified: false }` from a signature check on an unsigned request, unless the other signature option is positive.
- `host: { verified: false, family }` for a family the request does not name, such as `GPTBot` on a `Claude-User` request.
- [Unsupported evidence](#verification).

### Decision reporting (`onDecision`)

When `options.onDecision` is a function, `optimize` calls it exactly once per call, synchronously, just before returning. Non-function values are ignored. It receives four standard fields and, with `markdown: true`, a format. A Markdown response that names omitted forms also includes `omittedForms`, their count. Names and endpoints stay out of the decision.

```js
{ outcome: "optimized" | "unchanged" | "bypass" | "fallback", reason: string, bytesBefore: number | null, bytesAfter: number | null }
// with markdown: true, also
{ format: "markdown" | "html" | null }
// only for Markdown with an omission notice
{ omittedForms: number }
```

`format` names the rewrite that was served and is `null` whenever the original response is returned. Both formats report `reason: "optimized"`. If reading the `markdown` option itself throws, the `runtime_error` snapshot has four keys.

| `outcome` | `reason` values | `bytesBefore` / `bytesAfter` |
| --- | --- | --- |
| `bypass` (request) | `invalid_input`, `method_not_get`, `path_not_enrolled`, `query_string`, `unsafe_request_header`, `request_cache_control_malformed`, `request_no_transform`, `not_reader`, `markdown_not_preferred`, `interactive_agent`, `signed_browser_hint`, `crawler_not_eligible`, `ambiguous_agent`, `navigation_request` | `null` / `null`. The body is never read. |
| `bypass` (response) | `invalid_response`, `status_not_200`, `not_html`, `unsupported_charset`, `response_set_cookie`, `response_signed`, `cache_control_malformed`, `cache_control_forbidden`, `cache_control_not_public`, `cdn_cache_control_malformed`, `cdn_cache_control_forbidden`, `content_length_invalid`, `too_large`, `body_unavailable` | `null` / `null`. The body is never read, and `Content-Length` is not reported. |
| `fallback` (body read) | `too_large`, `binary_body`, `stream_error` | Bytes received before the read was abandoned (`null` if none) / `null` |
| `fallback` (empty) | `empty_body` | `0` / `0` |
| `fallback` (decode) | `invalid_utf8`, `unsupported_charset` | Full body size / same |
| `fallback` (HTML) | `malformed_html`, `html_shell`, `streamed_suspense`, `too_large`, `nul_byte`, `empty_body` | Full body size / same |
| `fallback` (Markdown) | `markdown_unavailable`, only for a client that may not have compact HTML | Full body size / same |
| `fallback` (unexpected) | `runtime_error` | `null` / `null` |
| `unchanged` | `no_change` | Full body size / same |
| `optimized` | `optimized` | Full body size / UTF-8 size of the rewritten body |

Byte counts are body bytes as `optimize` reads them (after any automatic `fetch()` decompression), never UTF-16 code units or the compressed transfer size. For `optimized`, `bytesAfter` is exactly the byte length of the rewritten body served. A streamed `too_large` reports at least `maxBytes + 1` (the chunk that crossed the cap is counted), because the final size is unknown. Only `optimized` returns a new `Response`. Every other outcome returns the original `response` object unread.

The snapshot carries only these codes and counts, never body text, URLs, paths, headers, user agents, credentials, or error messages. A callback that throws, or returns a promise that rejects, never changes the returned `Response` and never causes an unhandled rejection. Reasons are stable snake_case codes suitable for counters and logs.

### Timing (`onProcessingStart`)

When `options.onProcessingStart` is a function, `optimize` calls it with no arguments, at most once, after the whole body has been read and before any work on it. Time from there to `onDecision` to measure Marque's own work without the origin download. It is never called on a bypass, a failed body read (`too_large`, `binary_body` or `stream_error` while reading), or an empty body. Non-function values are ignored, and a callback that throws or rejects never changes the response.

### Stage timings (`onTimings`)

When `options.onTimings` is a function, `optimize` calls it exactly once per call, synchronously, just before returning and after `onDecision`, `onActions` and `onActionDelivery`. It receives a new plain object with exactly four keys, which say how long each stage of Marque's own work took.

```js
{ compactUs: number | null, cssUs: number | null, actionsUs: number | null, markdownUs: number | null }
```

| Key | Time spent on |
| --- | --- |
| `compactUs` | The HTML transform and encoding its result. Reading the body, decoding it and looking for `<meta charset>` are not included |
| `cssUs` | Reading the original page's `<style>` elements to find out which of its forms they hide. It is `null` when the page has no forms, or when neither Markdown nor declared actions needed them. Comparing the rules with each element is part of `actionsUs`, so that the clock is not read for every element |
| `actionsUs` | Everything else about actions: the page's own forms for Markdown, and [declared actions](#declared-actions-actions) in either format, including reading the finished page back |
| `markdownUs` | Converting the page to Markdown and checking its size, also when it is converted a second time because the actions did not fit |

- Each value is a whole number of microseconds, at least 1, or `null`. It is `null`, never `0`, when the stage did not run, when the clock did not advance, or when the clock is missing, fails, runs backwards or returns something other than a finite number during that stage. The other stages keep their times.
- The clock is `performance.now()`, the monotonic clock of the Web platform. Cloudflare Workers freeze it between I/O, so expect every value to be `null` in production there.
- No time is counted twice. `cssUs` is not part of `actionsUs`, and neither is part of `markdownUs`, so the four can be added up. The time from `onProcessingStart` to `onDecision` also covers decoding the page and building the response.
- A stage that runs more than once adds up its times. Work that ended in a fallback or at a limit counts as well, so a page that falls back as `malformed_html` still has `compactUs`.
- On a bypass, a failed body read, an empty body, or one that cannot be decoded (`invalid_utf8`, `unsupported_charset`), all four are `null` and the clock is never read.
- Without `onTimings`, the clock is never read and no timer is created. To measure only some requests, decide before the call and pass `onTimings` for those alone.

The object carries only these four values, never body text, URLs, paths, headers, selectors, action configurations or error messages. Non-function values are ignored, and a callback that throws or rejects never changes the response.

### The original page (`onOriginalHtml`)

When `options.onOriginalHtml` is a function, `optimize` calls it with the original page's decoded text just before it returns compact HTML. An adapter that converts that HTML to Markdown itself passes the text on to `htmlToMarkdown` as `originalHtml`. It is not called when `optimize` returns Markdown or the original response, so never for a [`markdownByAccept`](#markdown-for-other-clients-markdownbyaccept) client that is not a reader. Its errors never change the response.

### Internal module exports

`core/index.mjs` keeps exactly the 26 exports above. Adapters, tests, and tooling in a source checkout may also import these module-level helpers, which are not part of the stable public API.

- `core/agents.mjs`: `inspectAgent(request, options?)` returns the `classification` together with the facts behind it, all booleans or closed values: `ambiguous`, `matchedKinds`, `hasSignatureHeaders`, `hasSignedBrowserHint`, `hasKnownFetcherSignature`, `malformedUserAgent`, `malformedSignatureAgent`, `conflictingSignals`, `hasInteractiveConflict`, `hasCrawlerConflict`, and `verificationFailed`. `parseSignatureAgent(headerValue)` strictly parses the RFC 8941 string and dictionary forms and returns `{ valid, authorities }`. The authorities are sender-controlled text, so do not log them. `matchIpCidr(ip, cidr)` and `matchIpRanges(ip, ranges)` return booleans. None of them throws.
- `core/negotiation.mjs`: `rejectsMarkdown(acceptHeader)` returns `true` when `Accept` explicitly refuses UTF-8 `text/markdown` (`q=0`) or is oversized/malformed, and `false` when `Accept` is missing, empty, or omits `text/markdown` (such as `text/html` or `*/*`). Also re-exported from `core/policy.mjs`. Never throws.
- `core/policy.mjs`: `requestEligibility(request, paths, options?)` returns `{ ok: true }` or `{ ok: false, reason }`, and `inspectResponseEligibility(response, maxBytes)` returns `{ ok: true, charset }` or `{ ok: false, reason }`. Neither throws, and both use the `bypass` reason codes listed above. `requestEligibility` is `inspectRequestDelivery` without the mode, and `shouldOptimize` and `responseEligibility` are thin wrappers over the two. `isNavigationRequest(request)` is the navigation check above, and returns `true` for unknown or malformed values. `defensiveAgentOptions(options)` copies only `host`, `verifiedSignature` and `verifySignature`, and returns `undefined` when none is present. A missing or invalid `maxBytes` means `DEFAULT_MAX_BYTES`. `parseDirectives`, `directives`, `isPublicCacheControl`, `parseHtmlContentType`, and `CDN_CACHE_HEADERS` are exported here too.
- `core/optimize.mjs`: the header rules used for Markdown responses. `mergeRobotsTag(existingHeader, metaDirectives)` returns the merged `X-Robots-Tag` or `null`, `hasCanonicalLinkHeader(linkValue)` tells whether a `Link` value already names a canonical URL, and `formatCanonicalLink(canonicalUrl)` returns a `Link` entry, or `null` for an unusable URL.
- `core/actions.mjs`: `extractActionsFromTokens(tokens, options?)` works on buffered `inspectHtml` tokens, `extractActionsWithTimer(html, options, timer)` is `extractActions` for `optimize` alone, with the timer behind [`onTimings`](#stage-timings-ontimings) or `null`, `cssHiding(tokens)` returns a function of an element's name and raw attributes that says whether the page's `<style>` elements hide it (`true`, `false` or `"unclear"`), `renderActions(actions)` writes the Markdown section, `renderLeadingActions(actions)` and `renderOwnActions(actions)` write it with the lines that wrap or announce it, and `parseMarkdownActions(markdown, { onEntry }?)` reads it back. When there is a section before the page's text, it reads that one and the announced one for the page's own forms, and else the last section. It never takes a heading in a code block for a section. Neither [Marque's own lines](#where-they-go) nor a heading is enough on its own. `onEntry(action, { start, end })` is called for each action it returns, and `markdown.slice(start, end)` is that entry. All these places are UTF-16 offsets, and `end` is exclusive. `extractActionsFromTokens` takes `onEntry` too, but then each tag token needs the `start` and `next` that `inspectHtml` passes to `onSpan` right after the token. `compareActionContracts(expected, actual)` returns `null`, or a reason code for the first difference in tool name, method, endpoint, fields, required or repeated flags, allowed or fixed values, or query template.
  For [declared actions](#declared-actions-actions), `isPreparedActions(value)` recognizes only what this module's `prepareActions` returned, `toDeclaredActionContracts(prepared, path, url)` returns a page's actions in the shape of `extractActions`, `renderDeclaredActionsHtml(actions, { asciiOnly, origin, maxAddedBytes })` writes the forms and instructions using the public page’s `origin`. When supplied, `maxAddedBytes` limits the addition to that many UTF-8 bytes. If no layout fits, the function returns an empty string. `projectHtmlActions(compactHtml, { originalHtml, actions, url, path, maxBytes, maxOutputBytes, charset })` adds it to a page and returns `{ html, changed, appliedActions, appliedEndpoints, skippedDuplicates, diagnostic }`, where `appliedEndpoints` has the added actions' endpoints as configured. `selectDeclaredActions`, `admitDeclaredActions`, `declaredStatus` and `withoutProjectedActions` are shared with `markdown.mjs` and `optimize.mjs`.
- `core/markdown.mjs`: `inspectMarkdown(compactHtml, options?)` is `htmlToMarkdown` with a report: `{ markdown, reason, robots, robotsDirectives, canonical, ambiguousCanonical, stats }`, plus `actions` and `rejectedActions` when there are any. With the `actions` option it also has `declaredActions`, the `onActions` snapshot without `format`.
- `core/html.mjs`: `inspectHtml(html, options?)` runs the transform in one tokenizer pass and returns `{ html, changed, reason, stats }`, where `reason` is `optimized`, `no_change`, or a fallback code with `html: null`. Its `options.onToken` observer receives one plain object per token, with `kind` of `script`, `style`, `link`, `comment`, `tag`, or `text`. Tokens carry `inert` (inside an inert `<template>`), and `tag` and `text` tokens also carry `hidden` (inside a hidden element or closed `<dialog>`). Observer errors are ignored. `options.onSpan` receives the position of every tag, as `start` and `next`. `optimize` never passes either through. `declaredMetaCharset(html)` is the `<meta>` prescan. `optimizeHtml` here is the transform alone, and the public one in `core/optimize.mjs` adds declared actions.

Core modules import only these siblings.

| Module | Imports |
| --- | --- |
| `reader.mjs`, `negotiation.mjs` | None |
| `agents.mjs` | `reader.mjs`, `negotiation.mjs` |
| `policy.mjs` | `reader.mjs`, `agents.mjs`, `negotiation.mjs` |
| `html.mjs` | `policy.mjs`, `responsive.mjs` |
| `responsive.mjs` | `html.mjs` |
| `actions.mjs` | `html.mjs`, `policy.mjs` |
| `markdown.mjs` | `actions.mjs`, `html.mjs`, `policy.mjs` |
| `optimize.mjs` | `policy.mjs`, `html.mjs`, `actions.mjs`, `markdown.mjs`, `negotiation.mjs` |

`policy.mjs` stays free of `html.mjs`, `actions.mjs`, `markdown.mjs` and `optimize.mjs`, so request checks load no HTML or Markdown code.

### Platforms that cannot import the core

On a platform such as a CloudFront Function, inline `READER_PATTERN_SOURCE`, `READER_PATTERN_FLAGS`, and `UNSAFE_REQUEST_HEADERS` at build time. `AGENT_PATTERN_SOURCE` and `AGENT_PATTERN_FLAGS` can be inlined the same way.

```js
var READER = new RegExp(READER_PATTERN_SOURCE, READER_PATTERN_FLAGS); // values inlined at build time
var ua = (request.headers["user-agent"] || {}).value || "";
var unsafe = UNSAFE_REQUEST_HEADERS.some(function (h) { return h in request.headers; });
```

CloudFront lowercases viewer header names, matching `UNSAFE_REQUEST_HEADERS` directly. Cookies arrive in `request.cookies` alongside `headers.cookie`, so check both. Pre-checks only route the request, while `optimize()` or equivalent response checks make the final rewrite decision.

## Eligibility

### Request (`shouldOptimize`)

Every condition below must hold for `shouldOptimize` to return `true`.

- The HTTP method is `GET`. `HEAD` and all other methods pass through.
- `url.pathname` matches one entry in `paths` exactly. Matching is case-sensitive and includes trailing slashes, with no prefixes, wildcards, or extra percent-decoding. Standard `URL` parsing normalizes dot segments first, so `/guides/../pricing` resolves to `/pricing`.
- The URL has no query parameters (`url.search === ""`). An empty trailing `?` has `url.search === ""` and matches `/pricing` (matching CloudFront Functions, which cannot tell `/pricing?` from `/pricing`). Any non-empty query such as `?a`, `?=`, `?=1`, or `?&` is rejected. `/pricing/?` fails on the trailing slash, and URL fragments are ignored.
- None of the 23 headers in `UNSAFE_REQUEST_HEADERS` is present, listed in order as `cookie`, `authorization`, `proxy-authorization`, `range`, `if-range`, `poppy-session`, `x-prerender-revalidate`, `x-prerender-revalidate-if-generated`, `x-vercel-protection-bypass`, `x-vercel-set-bypass-cookie`, `x-draft-mode`, `x-preview`, `x-preview-token`, `cf-access-jwt-assertion`, `cf-access-client-id`, `cf-access-client-secret`, `rsc`, `next-router-state-tree`, `next-router-prefetch`, `next-router-segment-prefetch`, `next-action`, `x-nextjs-data`, and `x-middleware-subrequest`. The final seven are Next.js and React Server Components headers for RSC payloads, router prefetches, server actions, `getServerSideProps` data, and middleware subrequests.
- Request `Cache-Control` contains no `no-transform` directive and parses cleanly under RFC 9111 §5.2. Unknown directives like `x-no-transform` and quoted parameter values like `ext="a, no-transform"` do not trigger a bypass. Any malformed value fails closed and skips optimization.
- `isReader(request.headers.get("user-agent"))` returns `true` and no [reader conflict](#delivery-policy-inspectrequestdelivery) applies. With `markdown: true` and `markdownByAccept: true`, a client that is not a reader can qualify for [Markdown only](#markdown-for-other-clients-markdownbyaccept) instead.

### Response (`optimize`, checked before reading the body)

Every condition below must hold before `optimize` reads the body.

- The status code is `200`.
- The `Content-Type` essence is `text/html`. If a `charset` parameter is present, it must be a UTF-8 label or `us-ascii`/`ascii`. Any other charset (ISO-8859-1, Shift_JIS, windows-1252, UTF-16) bypasses the rewrite.
- The response has no `Set-Cookie`, `Signature`, or `Signature-Input` header.
- `Cache-Control` includes the `public` directive or a strictly positive unquoted `s-maxage` delta-seconds directive (RFC 9111 §5.2.2.10, e.g. `s-maxage=1800, stale-while-revalidate`; rejecting `s-maxage=0`, quoted, non-digit, valueless, or conflicting duplicate `s-maxage` values) and excludes `private` (including `private="..."`), `no-store`, and `no-transform`. A missing or empty `Cache-Control` bypasses.
- `CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control`, `Vercel-CDN-Cache-Control`, `Surrogate-Control`, and `Edge-Control` exclude `private`, `no-store`, and `no-transform`.
- Every cache header above parses cleanly. Any malformed `Cache-Control` or CDN cache header fails closed and bypasses.
- `Content-Length`, when present, is a plain decimal integer no larger than `maxBytes`. A malformed `Content-Length` bypasses.
- `response.body` exists and is neither used nor locked.

`Content-Encoding` is intentionally unchecked in `responseEligibility` because `fetch()` in Workers, Node, and Bun decompresses bodies automatically while leaving the `Content-Encoding` header intact. `maxBytes` applies to the decoded bytes, and `Content-Encoding` is deleted from a rewritten response.

Adapters wrapping a raw origin that does not auto-decode (a Lambda payload, framework handler, file read, or raw proxy) must decode compressed bodies before calling `optimize`, or bypass any `Content-Encoding` other than `identity` themselves. Body sniffing catches gzip, zstd, and most Brotli or deflate streams on early control bytes, though sniffing alone cannot prove every arbitrary byte stream is uncompressed.

### Cache-Control parsing

`parseDirectives(value)` in `core/policy.mjs` (exported from `policy.mjs` for adapters, omitted from `index.mjs`) enforces strict RFC 9111 §5.2 grammar for `Cache-Control` and all five CDN cache headers. Valid syntax is a comma-separated list of `token [ "=" ( token / quoted-string ) ]`, with optional spaces or tabs and optional empty elements (`max-age=0,,no-transform`). Quoted strings may hold commas, semicolons, and `\` escapes (for example `no-cache="Set-Cookie, Authorization"` or `ext="a\,b;\"c\\d"`). Directive names compare case-insensitively.

Any grammar violation marks the entire header `malformed` and returns an empty `Set`. Rejected shapes include a `"` where a directive name belongs (`public, "private"`), an empty name (`=1`) or value (`ext=`), a `"` or `\` in an unquoted value (`ext=a"b`), non-whitespace characters between a value and the next comma (`ext="foo"bar`, `foo bar`), an unclosed quoted string, and a dangling backslash. Strict parsing catches even-count stray quotes too. Because `Headers` joins repeated lines with `, `, two lines ending in unclosed quotes (`public, ext="unclosed` and `private, other="unclosed`) join into `public, ext="unclosed, private, other="unclosed`, where a naive quote-parity check would treat `private` as quoted text. Every policy gate fails closed when `malformed` is `true`. `directives(value)` remains exported from `policy.mjs` for compatibility and returns an empty `Set` on malformed input.

### Body (`optimize`)

- `optimize` reads at most `maxBytes` from `response.clone()`. If a chunked body exceeds `maxBytes` or errors while streaming, it cancels the clone reader and returns the original response unread.
- Every chunk is inspected as it arrives so undecoded binary streams abort on the first chunk without buffering up to `maxBytes`. A body bypasses if it opens with a gzip (`1f 8b`), zstd (`28 b5 2f fd`), or UTF-16 BOM signature (even split across chunks), or contains DEL (`7f`) or any C0 control byte outside tab, LF, FF, and CR (`00`–`08`, `0b`, `0e`–`1f`, including NUL). The tee behind `clone()` may read one chunk ahead.
- Fatal UTF-8 decoding rejects invalid UTF-8 sequences.
- With `charset=us-ascii`, any byte above `0x7f` bypasses.
- When `Content-Type` omits `charset`, the first 1,024 characters are prescanned attribute-aware like a browser's encoding prescan, skipping comments and other tags and checking `<meta charset>` and `<meta http-equiv="content-type" content="...charset=...">`. Any declared charset outside UTF-8 bypasses, except `<meta charset="us-ascii">` or `ascii` when every byte is `0x7f` or lower. Text inside `<meta name="description">` or commented-out `<meta>` tags is ignored.
- When the transform falls back, or leaves the HTML identical and no Markdown is served, `optimize` returns the original response so a page with nothing removable keeps its shared-cache headers.

Every bypass or fallback returns the exact original `response` object unread, and `optimize` never throws.

### Telling a pass-through from a rewrite

- With `optimize`, `result === response` holds for every bypass, fallback, and no-op, leaving the original body unread. `result !== response` holds only when the page was rewritten as compact HTML or Markdown.
- Adapters that read or re-wrap the body (for example to build a Lambda Function URL payload) should capture `const transformed = result !== response` before consuming `result`. Headers alone can be ambiguous because an ineligible private origin page may already carry `Cache-Control: private, no-store` and `Vary: User-Agent`.
- With `optimizeHtml`, `optimized !== html` holds only when the HTML changed.

## Rewritten responses

A rewrite returns a new `Response` with status `200` and the original `statusText`, copying all headers with these updates.

- Deleted headers include `content-length`, `content-encoding`, `etag`, `last-modified`, `accept-ranges`, `content-md5`, `digest`, `content-digest`, `repr-digest`, `cdn-cache-control`, `cloudflare-cdn-cache-control`, `vercel-cdn-cache-control`, `surrogate-control`, `edge-control`, `expires`, `age`, `cf-cache-status`, and `pragma`.
- `cache-control` is set to `private, no-store`.
- `User-Agent` is appended once to `Vary` (case-insensitive check). Existing tokens remain (`Accept-Encoding` becomes `Accept-Encoding, User-Agent`), and `Vary: *` stays `*`.
- With `markdown: true`, `Accept` is added to `Vary` in the same way, on compact HTML as well as Markdown (`Accept-Encoding` becomes `Accept-Encoding, Accept, User-Agent`).
- A Markdown rewrite sets `Content-Type` to `text/markdown; charset=utf-8` and `X-Content-Type-Options` to `nosniff`, replacing any origin value, so a browser never treats it as HTML.
- Markdown cannot carry `<meta name="robots">`, so a Markdown rewrite adds the page's rules to `X-Robots-Tag`, including any `follow` or `index` that still applies. They go before the first crawler-specific rule, so `googlebot: noarchive` on a page that says `noindex` becomes `noindex, googlebot: noarchive`. General rules the page contradicts are dropped: `index` and `all` for `noindex` or `none`, and `follow` for `nofollow` or `none`. If the page has no rules, or only says `index, follow`, `X-Robots-Tag` is left alone.
- A Markdown rewrite adds the page's `<link rel="canonical">` to `Link` as `<url>; rel="canonical"`, after any existing entries. It adds nothing if `Link` already names a canonical URL or has an unclosed `<` or quote, if the page names several different ones, or if the URL is unusable (not HTTP or HTTPS, a `.invalid` host, or credentials).
- Every other header stays intact, including `Content-Language` and, on compact HTML, `Content-Type`, `X-Content-Type-Options`, `X-Robots-Tag`, and `Link`.

After building the rewrite, `optimize` cancels the original response body to release the buffered tee branch. Run `optimize` in front of any shared cache of the final response, and verify with alternating browser and reader `GET` requests that each receives the right version.

## The HTML transform

The transform uses a small deterministic tokenizer implementing the WHATWG tokenizer states required for safe stripping (data, tags with quoted attributes where `>` inside quotes stays inside the tag, comments including `<!-->`, `<!--->` and `--!>`, RCDATA `title`/`textarea`, RAWTEXT `style`/`xmp`/`iframe`/`noembed`/`noframes`, `plaintext`, and script data including escaped and double-escaped states).

It removes six kinds of markup.

- `<script>` elements, except when `type` is `application/ld+json` (matched case-insensitively, trimmed, allowing `;` parameters). JSON-LD stays byte for byte even if its strings contain `<!--`, `<style>`, or `</style>`.
- `<style>` elements.
- Inline `style` attributes that contain only allowlisted presentation rules. Marque keeps the whole attribute if a rule is unknown or could affect meaning, such as `display:none` or `color:var(--ink)`. If a retained rule may use a CSS variable, Marque keeps inline variable definitions across the page. It leaves inline styles on and inside SVG, MathML and inert templates alone. It does not run a general CSS cascade.
- `<link>` elements whose whitespace-separated `rel` token list contains `stylesheet`, `preload`, or `modulepreload` (including `rel="alternate stylesheet"`).
- HTML comments in normal content. Comment-like text inside `<title>`, `<textarea>`, RAWTEXT elements, JSON-LD, and attribute values stays untouched.
- Responsive copies hidden at desktop width (`1440px`) by unambiguous pure viewport-width `@media` `display: none` rules on simple single selectors (`.class`, `#id`, or `tag`) from inline `<style>` blocks (such as Framer breakpoint duplicates and Tailwind `md:hidden`/`lg:hidden`). Unconditional hiding rules (like `.retired-plan { display: none }`), non-width `@media` (`prefers-color-scheme`, `hover`, `orientation`, `not`, `only`), complex selectors, `@supports`/`@layer`/nested rules, and any ambiguous cascade override fail closed and are never pruned. Pass `pruneResponsiveHidden: false` to keep these copies untouched.

All other markup and attributes stay intact, including the doctype, `<title>`, `<meta>`, `<link rel="canonical">`, headings, tables, lists, `<details>`, `<small>`, `<noscript>`, and `class`, `id`, `data-*`, `href`, `alt`, `aria-*`, `hidden`, and semantic attributes. A literal `<` or `>` in text (`< 5 seats`, `> $100`) stays as text.

The transform returns the input unchanged in five cases.

- The input is missing, empty, exceeds `maxBytes` in UTF-8 bytes, or contains NUL.
- The markup is malformed, meaning EOF arrives inside a tag, comment, doctype, `<script>`, `<style>`, `<title>`, `<textarea>`, another RAWTEXT element, or an inert `<template>`.
- The page trips the JavaScript shell heuristic (`html_shell`). Visible text outside `<noscript>`, `<script>`, `<style>`, `<title>`, inert `<template>`, hidden elements, closed `<dialog>`, and comments has fewer than `minTextLength` letters, digits, or currency symbols, or (when a non-JSON-LD `<script>` was removed) has fewer than 200 such characters and contains phrasing such as "enable JavaScript" or "JavaScript is required". Negated phrasing ("no JavaScript is required", "does not require JavaScript", "you don't need to enable JavaScript", "no need to enable JavaScript", "works without JavaScript") does not trigger this check. When a script is removed, partial shells (a near-empty `<main>` when the text outside header, nav, and footer is also under `minTextLength` or an app mount is near-empty too, a near-empty app mount surrounded only by header, nav, and footer text, or a short "enable JavaScript" notice outside that chrome) also fall back.
- Marque finds markup that browsers could read differently once something is removed. It looks for a stray `<` or `&` that would join the text after a removed node, raw text whose end depends on broken nesting around `<svg>`, `<math>` or `<select>`, content of a `<noscript>` that reaches past the first `</noscript>`, a `<frameset>`, and more than 256 open elements inside `<svg>` or `<math>`. This is a list of known cases, not a full HTML parser.
- The page holds an unresolved streamed React Suspense boundary (`streamed_suspense`): a removed script calls `$RC`, `$RS`, or `$RX` with an id that matches a `<template>` or hidden element on the page.

A plain `<template>` is inert because browsers never render its contents without script. Its contents (including scripts, styles, stylesheet links, and comments) stay byte for byte and never count toward visible text, so `<div id="root"></div><template>…prices…</template><script src="/app.js">` still falls back as a shell. An unclosed `<template>` also falls back. An HTML `<template>` in `<foreignObject>` is just as inert, but a `<template>` directly in `<svg>` or `<math>` is ordinary markup. A Declarative Shadow DOM `<template shadowrootmode="open|closed">` renders without script, so Marque treats it as normal content when `shadowrootmode` is ASCII case-insensitively equal to `open` or `closed` (no whitespace padding), unless it sits inside an inert template.

Text inside a `hidden` element (any value except `until-found`) or a `<dialog>` without `open` never counts as visible text either, though the text itself stays in the page.

`<svg>` and `<math>` receive lightweight foreign-content handling. CDATA sections stay intact, `<title>` is ordinary markup there, and self-closing `<script/>` and `<style/>` are removed. Non-self-closing `<style>` and `<script>` inside `<svg>` or `<math>` search for their closing tag outside CDATA sections and comments. Unclosed CDATA or comments, and other markup before the closing tag, fall back. For `<script>`, `<style>`, `<title>`, CDATA sections and `<template>`, content that a browser reads as HTML, such as in `<foreignObject>`, `<desc>`, `<mtext>` or after a breakout tag like `<p>`, follows the rules for HTML. Character reference decoding in `type` or `rel` attributes is outside scope.

## Comparing `optimize` and `optimizeHtml`

- `optimizeHtml` has no HTTP request or response context. It assumes the caller approved the route at build time, skipping user-agent, method, path, query, unsafe header, status, `Content-Type`, charset, and `Cache-Control` checks. Callers serving its output must configure headers themselves so the reader variant stays `private, no-store` and separate from browser pages.
- Because `optimizeHtml` takes a decoded string, byte-level checks (gzip/zstd signatures, UTF-16 BOM, C0 control bytes, invalid UTF-8, `us-ascii` high bytes, `<meta charset>`) do not apply. The NUL check still runs.
- Both entry points share the same tokenizer, UTF-8 byte cap, malformed-input fallback, and shell detection, producing identical HTML bodies for the same input, also with the same `actions` and `url`.
- When nothing changes, `optimize` returns the original `Response` object and `optimizeHtml` returns the original string.

## Develop and test

Runtime modules stay compatible with Node `>=22.0.0`. To run the full test suite, use a current Node 22 or 24 patch release. It runs offline, with zero packages to install.

```sh
npm test
npm test -- --test-reporter=spec
```

`npm test` runs `core/scripts/run-tests.mjs`, which recursively discovers every `*.test.mjs` file under `core/`, `cache/`, `analytics/`, `adapters/`, and `integration/` (skipping `node_modules` and missing directories) and passes them to `node --test`. Finding zero test files exits with status `1`. The separate research prototypes under `examples/` run on other toolchains (Bun for `examples/agent-edge`, Python/`uv` with `jsonschema` for `examples/portable-history`) and are skipped by `npm test`.

Two opt-in suites run against a real Redis or Valkey server and stay outside `npm test`: `npm run test:cache:redis` and `npm run test:analytics:redis`. Each starts its own local server. Set `MARQUE_REDIS_BIN` to choose the server binary (default `redis-server`) and `MARQUE_NODE_REDIS_MODULE` to point at an installed node-redis package. The cache suite has a small built-in client and can run without node-redis.

`core/scripts/` is a development helper and may import `node:*`. `core/portability.test.mjs` enforces that every runtime module reachable from `core/index.mjs` imports only sibling `./` modules with zero `node:*`, `require`, or Node-only globals.
