# Integration demo and acceptance suite

This folder holds the tests that cross module boundaries: the shared acceptance suite for adapters, the end-to-end CLI and analytics tests, and the release checks. It also has a small demo and Kestrel, the fictional site that the demo and tests run against. The default tests run offline on Node 22+ against the real [`core/index.mjs`](../core/index.mjs).

## Quickstart demo

```sh
node integration/demo.mjs
```

`npm run demo` runs the same command. It sends requests to the Kestrel site in process, without opening a port, and checks:

- **Enrolled pages (`/pricing`, `/guides/migration`).** Compares browser bytes against `Claude-User/1.0` bytes, verifies every price, plan limit, canonical tag, and JSON-LD block stays intact, confirms `Cache-Control: private, no-store` and `Vary: User-Agent`, and checks that all stale headers and removable markup are gone.
- **Excluded pages (`/app`, `/pricing-estimator`, `/old-pricing`, `/account`).** Confirms readers receive the exact origin response byte for byte.
- **Shared cache isolation.** Runs `browser -> reader -> browser -> reader` and `reader -> browser -> reader` through an in-memory shared cache and confirms only the origin HTML is stored.

The byte counts describe these fixture pages. They don't predict savings on your site, and they say nothing about whether assistants cite a page more often.

Pass `--serve [port]` to serve the same handler on `127.0.0.1` (port `4173` by default, or `0` for any free loopback port) so you can inspect responses with `curl`. Plain `demo.mjs` and automated tests never open a port.

```sh
node integration/demo.mjs --serve
curl -s -A "Claude-User/1.0" http://127.0.0.1:4173/pricing                       # compact HTML body
curl -s -o /dev/null -D - -A "Claude-User/1.0" http://127.0.0.1:4173/pricing     # reader headers (GET, private, no-store)
curl -s -A "Mozilla/5.0 Chrome/131" http://127.0.0.1:4173/pricing                # original browser HTML
curl -si -A "Claude-User/1.0" http://127.0.0.1:4173/old-pricing                  # 301 redirect, untouched
```

Avoid `curl -I` when inspecting reader headers because `HEAD` bypasses optimization by design.

## Tests

These need Node 22 or newer and no installed packages.

```sh
node --test integration/*.test.mjs   # integration folder only
npm test                             # core/, cache/, analytics/, adapters/, and integration/
```

Two more suites need a Redis or Valkey binary and aren't part of `npm test`. Each starts its own Redis or Valkey on a free local port and removes it afterward.

```sh
export MARQUE_REDIS_BIN=redis-server                               # or valkey-server, as a name or path
export MARQUE_NODE_REDIS_MODULE=/path/to/node_modules/redis        # an installed node-redis package
npm run test:cache:redis                                           # cache/redis-live.mjs
npm run test:analytics:redis                                       # integration/analytics-queue-redis.live.mjs
```

`npm run verify:edge` runs the offline Cloudflare edge, cache, and rollback verifier (see [`adapters/cloudflare/README.md`](../adapters/cloudflare/README.md)). For `marque check`, see the CLI guide in [`cli/README.md`](../cli/README.md); for packaging, see [`release/README.md`](../release/README.md).

## The Kestrel sample site

`site/origin.mjs` exports `fetchOrigin(request)`, a deterministic in-process origin for `https://kestrel.example` with `ENROLLED_PATHS = ["/pricing", "/guides/migration"]`. Public pages emit `CDN-Cache-Control`, `Vercel-CDN-Cache-Control`, and `Surrogate-Control`, matching the offline mirror in `adapters/aws/` (keep both in step when changing headers). The acceptance harness also injects `EXTRA_CACHE_HEADERS` (`Vercel-CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control`, `Edge-Control`, `Expires`, `Age`, `Pragma`) to verify every adapter strips them on reader responses while keeping them on browser responses.

| Path | Role |
| --- | --- |
| `/pricing`, `/guides/migration` | Enrolled public HTML pages (`Cache-Control: public`, accurate with JavaScript and CSS disabled) |
| `/app` | Excluded JavaScript shell with no facts until script runs |
| `/pricing-estimator` | Excluded CSS-dependent page where removing `<style>` exposes retired and annual prices next to monthly ones |
| `/old-pricing` | `301` redirect passed through untouched |
| `/account` | Private signed-in page passed through untouched |

`/app` and `/pricing-estimator` are the reason enrollment takes a list of exact, reviewed paths.

## Layout

- `site/` holds the Kestrel origin and HTML fixtures.
- `fixtures/cases.mjs` holds user-agent groups, enrolled-page expectations, `STALE_HEADERS`, excluded routes, `INELIGIBLE_REQUESTS`, `INELIGIBLE_RESPONSES`, `FRAMEWORK_REQUEST_HEADERS`, and cache sequences.
- `acceptance/harness.mjs` exports `registerAcceptanceSuite`, which runs the full matrix against any Web-standard adapter.
- `test-helpers/shared-cache.mjs` provides a small shared HTTP cache for poisoning checks.
- `acceptance.test.mjs` runs the suite against minimal `core.optimize(request, await upstream(request), ENROLLED_PATHS)` plus direct core contract assertions.
- `prebuilt.test.mjs` runs the suite against a minimal build-time adapter using `optimizeHtml` and `prebuilt: true`.
- `demo.mjs` and `demo.test.mjs` implement and test the quickstart demo.
- `check-fixtures/pages.mjs` holds deterministic HTML fixtures for `marque check` verdict paths (positive pages, JS-only vs. plain HTML actions, empty app mounts, unfinished streamed Suspense, CSS-hidden conflicting prices, and decoy markup).
- `audit.test.mjs` runs the offline suite for `marque audit`: URL lists, sitemaps, static builds, limits, privacy, and exit codes.
- `check.test.mjs` runs the offline end-to-end suite for `marque check` (see [`cli/README.md`](../cli/README.md)).
- `check-action-availability.test.mjs` checks how much of a response a reader needs to see each complete action in HTML and Markdown.
- `rehearse.test.mjs` checks [task completion](../cli/REHEARSE.md) against site events. The reader loses the lookup when it sees only a form and recovers it when the plain instructions are present. Other cases include lost replies, duplicate orders and spending limits.
- `rehearse-answer.test.mjs` and `answer-verification.test.mjs` check [final answers](../cli/REHEARSE.md#verify-the-final-answer-optional) against site evidence. The offline `fixtures/answer-*` cases record the same site events, but only the correct answer passes.
- `experiment.test.mjs` compares [paired tasks](../cli/EXPERIMENT.md) across readers and candidate sites. The offline workshop in `fixtures/experiment-*` checks stock, approval before sending and a returns policy.
- `rehearse-replay.test.mjs` grades the [three recorded stock checks](../cli/REHEARSE.md#replay-recorded-sessions) in `fixtures/handoff-*.json`. It checks missing reader details, late steps, rejected submissions, ambiguous phrases and duplicate charges after a lost receipt.
- `configured-actions.test.mjs` checks the same action across hosts, including its placement on long pages.
- `action-handoff.test.mjs` follows a configured lookup through [buyer confirmation](ACTION_HANDOFF.md) with an in-memory publisher. It checks cancellation, failure and repeat submissions.
- `buyer-journey.test.mjs` runs an offline end-to-end buyer-action test pairing `marque check`, the Cloudflare adapter, and a surviving native `GET` form on loopback `127.0.0.1`.
- `edge-verify.test.mjs` runs the offline and loopback-HTTP suite for `adapters/cloudflare/verify.mjs` (`npm run verify:edge`).
- `analytics-queue.test.mjs` runs every adapter through a durable queue to the [example collector](../examples/analytics-collector/README.md) and `marque report`, using the [queue ingress and worker](../examples/analytics-queue/README.md) and an in-memory Redis model.
- `analytics-queue-redis.live.mjs` runs the same queue on a real Redis or Valkey server, through outages, crashes, and dead letters. It is opt-in with `npm run test:analytics:redis`.
- `aws-queue.test.mjs` runs durable AWS analytics through both packaged Lambdas with in-memory SQS, SNS and Secrets Manager. It tests the [example collector](../examples/analytics-collector/README.md), `marque report` and a simulated PostHog endpoint. Live AWS permissions need [their own check](../adapters/aws/README.md#unverified-live-aws-checks).
- `portability-boundaries.test.mjs` imports every package export and adapter entrypoint in a fresh process to check that each loads offline, without third-party packages, and links only the layers it may use. It also scans runtime source for third-party imports, allowing only lazy AWS SDK clients on the AWS analytics path.
- `release.test.mjs` covers packaging, `npm pack`, the reproducible source archive, and CI contract tests (see [`release/README.md`](../release/README.md)).

## Shared fixtures

- `STALE_HEADERS` lists validators, encodings, digests, and shared-cache headers that must be absent on rewritten responses (`etag`, `content-length`, `content-encoding`, `last-modified`, `accept-ranges`, `content-md5`, `digest`, `content-digest`, `repr-digest`, `cdn-cache-control`, `cloudflare-cdn-cache-control`, `vercel-cdn-cache-control`, `surrogate-control`, `edge-control`, `expires`, `age`, `pragma`).
- `EXTRA_CACHE_HEADERS` adds CDN and legacy lifetime headers upstream via `withExtraCacheHeaders` so tests prove readers drop them while browsers keep them.
- `INELIGIBLE_REQUESTS` tests enrolled paths with a reader `User-Agent` that must still pass through untouched, covering query strings, `HEAD`, `POST`, credentials (`authorization`, `proxy-authorization`, `cookie`, `cf-access-jwt-assertion`, `cf-access-client-id`), `poppy-session`, previews and bypasses (`x-preview`, `x-draft-mode`, `x-prerender-revalidate`, `x-vercel-protection-bypass`), `range`, `if-range`, `Cache-Control: no-transform`, and malformed `Cache-Control` strings (both unclosed and combined stray quotes). A bare trailing `?` (`/pricing?`) counts as no query and is verified to optimize across all adapters.
- `INELIGIBLE_RESPONSES` verifies pass-through for non-`200`, non-HTML, non-UTF-8 (`charset=iso-8859-1`), RSC payload (`text/x-component`), missing or non-`public` `Cache-Control`, `private`, `no-store`, `no-transform`, `Vercel-CDN-Cache-Control: private`, `Edge-Control: private`, `Set-Cookie`, and `Signature`.
- `FRAMEWORK_REQUEST_HEADERS` lists `rsc`, `next-router-state-tree`, `next-router-prefetch`, `next-router-segment-prefetch`, `next-action`, `x-nextjs-data`, and `x-middleware-subrequest` as an independent regression expectation checked against `core.shouldOptimize` and every adapter.

## Writing adapter acceptance tests

Each Web-standard adapter exports `createHandleRequest({ paths, upstream })`, returning `handleRequest(request) => Promise<Response>` (or a promise of one for prebuilt adapters). Register the shared suite in `adapters/<name>/<name>.test.mjs`.

```js
import { registerAcceptanceSuite } from "../../integration/acceptance/harness.mjs";
import { ENROLLED_PATHS } from "../../integration/site/origin.mjs";
import { createHandleRequest } from "./index.mjs";

registerAcceptanceSuite({
  name: "cloudflare",
  createHandler: (upstream) => createHandleRequest({ paths: ENROLLED_PATHS, upstream }),
});
```

`registerAcceptanceSuite` accepts `{ name, createHandler, handleRequest, core, ignoreHeaders = [], checkUpstreamResponses = true, prebuilt = false, describe, test }`.

- `prebuilt: true` adapts upstream-cache checks for build-time adapters such as `static`, where the build reads enrolled pages once and readers never hit `upstream`. Exact hit/miss counts are relaxed while still asserting untouched browser bytes, shareable browser responses, non-shareable optimized reader responses, and origin-only cache entries.
- `checkUpstreamResponses: false` omits runtime response mutation tests (`INELIGIBLE_RESPONSES`, `EXTRA_CACHE_HEADERS`) for build-time adapters that enforce eligibility at build time.
- Passing `core` adds direct contract assertions verifying lowercase `UNSAFE_REQUEST_HEADERS`, bare `?` vs `?plan=team`, `Response` object identity on passthrough vs rewrite, and CDN header stripping.

The harness also runs alternating `browser -> reader -> browser -> reader` and `reader -> browser -> reader` sequences through a shared cache behind the adapter, plus a `reader -> browser` poisoning check on a shared cache in front of it. See [`ADAPTER_ROUTES.md`](ADAPTER_ROUTES.md) for per-adapter routing, cache safety, and host limits.

The full repository also has two research prototypes, [`examples/agent-edge`](https://github.com/KomodoInsure/marque/tree/main/examples/agent-edge) (Bun) and [`examples/portable-history`](https://github.com/KomodoInsure/marque/tree/main/examples/portable-history) (Python and `uv`). The source archive and `npm test` exclude both.
