# integration/

## Quickstart

```
node integration/demo.mjs
```

Zero install and fully offline. It runs in well under a second, exits 0 and leaves no port open. It runs the real `core/index.mjs` in front of the Kestrel sample site and prints a side-by-side summary:

- **Enrolled pages** (`/pricing`, `/guides/migration`): browser bytes against AI-reader bytes (`Claude-User/1.0`) and the percentage saved. Every price and plan limit is kept, the canonical link and JSON-LD stay intact, and the reader gets `Cache-Control: private, no-store` and `Vary: User-Agent`. Stale headers and leftover bloat: none.
- **Excluded pages** (`/app` JS shell, `/pricing-estimator` CSS-dependent pricing, `/old-pricing` 301, `/account` private): the reader gets the origin response byte for byte.
- **Shared cache**: `browser → reader → browser → reader` and `reader → browser → reader` through a shared cache. The cache only ever holds the origin HTML, so it is never poisoned.

To poke at it with `curl`, add `--serve [port]`. It binds `127.0.0.1` only, port 4173 by default (`0` picks a free one), and is never started by the plain command or by tests:

```
node integration/demo.mjs --serve
curl -s  -A "Claude-User/1.0"        http://127.0.0.1:4173/pricing   # compact HTML
curl -s -o /dev/null -D - -A "Claude-User/1.0" http://127.0.0.1:4173/pricing   # reader headers (GET; curl -I sends HEAD, which passes through)
curl -s  -A "Mozilla/5.0 Chrome/131" http://127.0.0.1:4173/pricing   # original bytes
curl -si -A "Claude-User/1.0"        http://127.0.0.1:4173/old-pricing
```

## Tests

Node 22+ only. No install, no network:

```
node --test integration/*.test.mjs   # this folder
npm test                             # core/, adapters/ and integration/
```

This folder holds a cross-adapter acceptance suite. Every Marque adapter runs against the same fictional site and must meet the same expectations. The suite runs against the real `core/index.mjs`.

## The Kestrel site

`site/origin.mjs` exports `fetchOrigin(request)`, an in-process origin for `https://kestrel.example`. It is deterministic and has no listening port. `ENROLLED_PATHS = ["/pricing", "/guides/migration"]`. Public pages send `CDN-Cache-Control`, `Vercel-CDN-Cache-Control` and `Surrogate-Control`. The headers match the offline mirror in `adapters/aws/` exactly, so change both together. To cover other platforms, the harness wraps the origin with `EXTRA_CACHE_HEADERS` (`Vercel-CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control`, `Edge-Control`, `Expires`, `Age`, `Pragma`). Every adapter must drop all of them, along with the rest of `STALE_HEADERS`, from the reader variant, and browsers must keep them.

| Path | Role |
| --- | --- |
| `/pricing`, `/guides/migration` | **Enrolled.** Public, `Cache-Control: public`, readable with JavaScript and CSS off |
| `/app` | **Out of scope.** JS shell, no facts without its script |
| `/pricing-estimator` | **Out of scope.** CSS hides conflicting prices; stripping it would show them side by side |
| `/old-pricing` | 301 redirect. Passed through untouched |
| `/account` | Private and signed-in. Passed through untouched |

`/app` and `/pricing-estimator` are the reason enrollment is an explicit list of exact paths, never a pattern.

## Layout

- `site/`: the Kestrel origin and its pages.
- `fixtures/cases.mjs`: user-agents, enrolled-page expectations, `STALE_HEADERS`, excluded routes, `INELIGIBLE_REQUESTS`, `INELIGIBLE_RESPONSES`, `FRAMEWORK_REQUEST_HEADERS` and cache sequences.
- `acceptance/harness.mjs`: `registerAcceptanceSuite`, which runs every case against an adapter.
- `test-helpers/shared-cache.mjs`: a tiny shared HTTP cache for cache-poisoning checks.
- `acceptance.test.mjs`: the suite against the smallest adapter, `core.optimize(request, await upstream(request), ENROLLED_PATHS)`, plus direct contract checks on `core/index.mjs`.
- `prebuilt.test.mjs`: the suite against a static-style adapter (variants built up front with `optimizeHtml`), using `prebuilt: true`.
- `demo.mjs` and `demo.test.mjs`: the quickstart, and a test that runs it and checks its output.

## Shared fixtures

- `STALE_HEADERS`: validators, encodings and shared-cache lifetimes a reader variant must not carry. That includes every CDN cache header plus `edge-control`, `expires`, `age` and `pragma`.
- `EXTRA_CACHE_HEADERS`: headers the harness adds to origin responses (`withExtraCacheHeaders`) to prove the stripping above.
- `INELIGIBLE_REQUESTS`: enrolled path and reader UA, but core must pass the request through. Covers a query string, `HEAD`, `POST`, viewer credentials (`authorization`, `proxy-authorization`, `cookie`, `cf-access-jwt-assertion`, `cf-access-client-id`), `poppy-session`, previews and bypasses (`x-preview`, `x-draft-mode`, `x-prerender-revalidate`, `x-vercel-protection-bypass`), `range`, `if-range`, `Cache-Control: no-transform` and a malformed `Cache-Control` (`ext="unclosed, no-transform`) that core must reject because the unclosed quote may hide `no-transform`. A bare trailing `?` (`/pricing?`) is not in the list. Core treats it as no query, the same as CloudFront, and the harness checks that every adapter optimizes it.
- `INELIGIBLE_RESPONSES`: an eligible request whose origin response must not be rewritten. Covers non-200, non-HTML, non-UTF-8 HTML (`charset=iso-8859-1`), an RSC payload (`text/x-component`), missing or non-`public` caching, `private`, `no-store`, `no-transform`, `Vercel-CDN-Cache-Control: private`, `Edge-Control: private`, `Set-Cookie` and `Signature`.
- `FRAMEWORK_REQUEST_HEADERS`: `rsc`, `next-router-state-tree`, `next-router-prefetch`, `next-router-segment-prefetch`, `next-action`, `x-nextjs-data` and `x-middleware-subrequest`. Core rejects all of them (they are in `UNSAFE_REQUEST_HEADERS`) and still checks that the response is `text/html`. The list is kept separate from core's as an independent expectation: the harness checks each one against `shouldOptimize` and through every adapter. Platform routers, especially Vercel's, should bypass Marque when any of them is present and test that against this list.

## The core contract

The suite uses `core/index.mjs`:

- `isReader(userAgent): boolean`
- `shouldOptimize(request, paths): boolean`
- `async optimize(request, response, paths, options?): Promise<Response>`
- `optimizeHtml(html): string`

Core also exports `READER_PATTERN_SOURCE`, `READER_PATTERN_FLAGS`, `UNSAFE_REQUEST_HEADERS` and `DEFAULT_MAX_BYTES` for platforms that have to copy its rules into config.

## Adapters

Each adapter exports `createHandleRequest({ paths, upstream })`. It returns `handleRequest(request) => Promise<Response>`, or a promise of one for adapters that build first. Each adapter adds one test file:

```js
// integration/cloudflare.test.mjs
import { registerAcceptanceSuite } from "./acceptance/harness.mjs";
import { ENROLLED_PATHS } from "./site/origin.mjs";
import { createHandleRequest } from "../adapters/cloudflare/index.mjs";

registerAcceptanceSuite({
  name: "cloudflare",
  createHandler: (upstream) => createHandleRequest({ paths: ENROLLED_PATHS, upstream }),
});
```

Options: `registerAcceptanceSuite({ name, createHandler, handleRequest, core, ignoreHeaders = [], checkUpstreamResponses = true, prebuilt = false, describe, test })`.

- `prebuilt: true` is for adapters that serve readers a variant built ahead of time, such as `static`. Those readers never reach `upstream`, and the build reads every enrolled page once. So the upstream-cache sequences skip the exact hit and miss counts, and they accept more than one shared entry, for example when the build read differs in `Accept-Encoding`. Everything else is still checked: every browser gets the exact origin bytes and a shareable response, every reader gets optimized HTML that is not shareable, and every stored entry for the path is the origin HTML. Without `prebuilt`, the strict checks stay: one entry, one miss, `visitors − 1` hits.
- `checkUpstreamResponses: false` is also for build-time adapters. They validate eligibility at build time, so the tests that feed edited origin responses through the adapter (`INELIGIBLE_RESPONSES`, `EXTRA_CACHE_HEADERS`) are left out entirely rather than reported as skipped.
- With `core`, the contract checks also cover these: `UNSAFE_REQUEST_HEADERS` is lowercase and every entry disables the rewrite; a bare `?` is optimized and `?plan=team` is not; `optimize` returns the *same* `Response` object when it doesn't transform and a new one when it does; and the extra CDN cache headers are stripped for readers and kept for browsers.

The suite also runs alternating `browser → reader → browser → reader` and `reader → browser → reader` through a shared cache behind the adapter, plus a `reader → browser` poisoning check on a shared cache in front of it. For file layouts, lifecycles, per-platform cache safety and limits, see [ADAPTER_ROUTES.md](ADAPTER_ROUTES.md).
