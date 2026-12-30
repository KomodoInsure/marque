# Compact page cache

The cache keeps compact pages, so a repeat visit by an AI reader needs neither a fetch of the original page nor another `optimize()` run. By default pages stay in the memory of one server instance. They can also live in a [store that instances share](#share-pages-between-instances). The cache is off until you turn it on.

- **It follows the origin's headers.** A page is stored only when its own `Cache-Control` says a shared cache may store it. Anything ambiguous is served but not stored.
- **It never serves an expired page on its own authority.** The origin must confirm it with a `304` first, and origin errors reach the reader.
- **It needs no backing service and has no dependencies.** The code lives in the top-level [`cache/`](../../cache/README.md) folder (`@komodoinsure/marque/cache`), uses standard Web APIs and contains nothing specific to Vercel or Next.js. The Redis/Valkey store is a separate, opt-in import, `@komodoinsure/marque/cache/redis`. `adapters/vercel/cache.mjs` only re-exports `cache/index.mjs`, so existing imports keep working.

Readers always receive `Cache-Control: private, no-store`, so no browser or CDN cache keeps the compact page. Browsers never reach this code.

This guide covers the caching rules and the Vercel setup. [`cache/README.md`](../../cache/README.md) covers the store contract, Redis and Valkey, and the conformance tests for a store of your own.

## Turn it on

```js
export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = createHandler({
  paths: ["/pricing", "/guides/migration"],
  cache: true,
});
```

`createHandler` and `createHandleRequest` take the same `cache` option:

| `cache` | Effect |
| --- | --- |
| omitted, `false`, `null` | Off |
| `true` | A new in-memory cache with the defaults |
| an options object | A new cache with these options, such as a shared `store` |
| a `createCompactHtmlCache()` result | Your own cache, which you can also purge and inspect. It may come from another installed copy of `@komodoinsure/marque/cache` |

Anything else, including an unknown option or a value out of range, throws a `TypeError` at startup.

Create your own cache once, at module scope. This example runs as it is from the root of a Marque checkout, with a stub in place of your site:

```js
import { createCompactHtmlCache, createHandler } from "./adapters/vercel/handler.mjs";
import { FRAMEWORK_HEADERS } from "./adapters/vercel/rewrites.mjs";

const cache = createCompactHtmlCache({ maxTtlMs: 60_000, absentOnlyVaryHeaders: FRAMEWORK_HEADERS });

let fetches = 0;
const upstream = async () => {
  fetches++;
  return new Response(
    "<!doctype html><title>Pricing</title><style>p{color:red}</style><p>Starter is $19 per seat per month, billed monthly.</p>",
    { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300", etag: '"v1"' } },
  );
};
const { GET } = createHandler({ paths: ["/pricing"], upstream, cache }); // omit `upstream` in production

const visit = () => GET(new Request("https://example.com/api/marque/pricing", { headers: { "user-agent": "Claude-User/1.0" } }));
await visit();
await visit();
console.log(fetches, cache.stats().hits, cache.stats().entries); // 1 1 1

console.log(cache.invalidate("https://example.com/pricing")); // 1
await visit();
console.log(fetches); // 2
```

**Next.js App Router:** pass `absentOnlyVaryHeaders: FRAMEWORK_HEADERS` when you create the cache yourself, as above. Next.js adds `Vary: RSC, Next-Router-State-Tree, ...` to its pages, and without this option they are not stored. `cache: true` and an options object set it for you.

## Share pages between instances

Pass a `store` to let every instance use the pages that one of them fetched, and to make one purge count for all:

```js
import { createRedisCacheStore } from "@komodoinsure/marque/cache/redis";

// `client` is your own connected Redis or Valkey client. Do not reuse the one for an analytics queue.
const store = createRedisCacheStore({ client });

export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = createHandler({
  paths: ["/pricing", "/guides/migration"],
  cache: {
    store,
    frontCache: true,
    version: process.env.VERCEL_DEPLOYMENT_ID,
  },
});
```

Marque does not install or connect a Redis client. Any other store that meets the [store contract](../../cache/README.md) works too.

**On Vercel and Next.js, pass options like these rather than a cache you made.** `createHandler` then sets `absentOnlyVaryHeaders: FRAMEWORK_HEADERS` for you. It also works when `@komodoinsure/marque/cache` is installed separately from a copied `adapters/vercel/`.

- **`frontCache: true`** also keeps copies in the instance's memory. The shared store confirms each copy before every use, so this saves transferring the page, not the round trip, and a purge anywhere holds for the next request everywhere. The store must have `validate()`.
- **`version`** keeps deployments apart. A new one starts empty, and a purge in one never affects another. Where the variable is not set, `version` is `"1"`. Use `namespace` to keep several sites apart in one store.
- **Limits.** Marque caps the variants per URL (`maxVariantsPerUrl`), the size of each entry (`maxEntryBytes`) and its lifetime (`maxTtlMs`). It does not cap how much the store holds across URLs. In Redis or Valkey, set `maxmemory` and an eviction policy for that.
- **Keep the cache store separate from an analytics queue.** A cache is disposable and needs eviction turned on. A [durable analytics queue](../../analytics/QUEUE.md) must never lose entries and needs `maxmemory-policy noeviction`. That setting applies to a whole server, so use two servers, not two key prefixes or database numbers.

### When the store fails

A store that is down, returns something unusable, or takes longer than `storeTimeoutMs` costs a trip to the origin, never an error for the reader. `stats().storeErrors` counts these failures, and `onStoreError` receives `{ op, reason }` without a URL or an error message.

If a page changes or is purged while the store cannot be reached, this instance remembers that and fetches the page from the origin. Once the store is back, the next request for the page repeats the purge before the store is used for it again.

Only a purge that the store confirms ends this, never the passing of time. The number of such records is limited: when there are more, one record for everything replaces them, and the instance clears its `namespace` and `version` once the store is back. An instance that stops before then loses its records.

**During an outage or partition, no instance can tell the others.** An instance that still reaches the store, or that starts later, can serve the old page until it expires. So:

- keep `maxTtlMs` as short as the longest delay you accept,
- purge again after recovery, and check that the promise resolves,
- or deploy with a new `version`.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `maxEntries` | `64` | Pages in memory, counting each variant. Not a limit on a shared store |
| `maxBytes` | `4_194_304` (4 MiB) | Total size in memory: bodies, headers, keys and a fixed overhead per entry. Not a limit on the total in a shared store |
| `maxEntryBytes` | `524_288` (512 KiB) | Largest entry. A larger page is served but not stored. It drops older copies of the same variant, and older variants stored under a different `Vary`. Other variants and newer versions stay. Cannot exceed `maxBytes` |
| `maxVariantsPerUrl` | `4` | Variants of one URL |
| `maxTtlMs` | `300_000` (5 min) | Longest time a page is reused without asking the origin. `0` revalidates every time |
| `maxStaleRevalidateMs` | `3_600_000` (1 h) | How long an expired page with an `ETag` is kept for revalidation |
| `coalesce` | `true` | Let concurrent requests for one page share a fetch |
| `maxInflight` | `64` | Fetches that others may wait for at one time |
| `maxCoalescedWaiters` | `32` | Requests that may wait for one fetch |
| `maxVaryHeaderBytes` | `256` | Longest value of any header in `allowedVaryHeaders`. A request with a longer one bypasses the cache |
| `requestIdentityEncoding` | `true` | Fetch pages for the cache with `Accept-Encoding: identity` ([why](#uncompressed-fetches)) |
| `storeTimeoutMs` | `250` | Longest total time a request waits for a shared store, over all its operations. Fetching and optimizing the page do not count |
| `store` | this instance's memory | Where pages are kept |
| `frontCache` | off | `true`, or memory limits such as `{ maxEntries: 32 }`: keep copies of a shared store's pages in memory |
| `namespace`, `version` | `"default"`, `"1"` | Caches on one store share pages only when both are equal. 1 to 64 letters, digits, `.`, `_`, `:` or `-` |
| `onStoreError` | none | Called with `{ op, reason }` for each store failure while a request is served |
| `allowedOrigins` | any | Cache only these origins, such as `["https://example.com"]` |
| `allowedVaryHeaders` | `["accept", "accept-language"]` | `Vary` names that get one variant per value |
| `absentOnlyVaryHeaders` | `[]` | `Vary` names accepted because a request that carries one never uses the cache |
| `extraReplayHeaders` | `[]` | More static response headers to repeat on reused pages |
| `now` | `Date.now` | Clock in epoch milliseconds, for tests |

Header names are lowercase. Names that carry credentials or differ per client are refused. `DEFAULT_CACHE_OPTIONS` holds the first twelve rows. `isCompactHtmlCache(value)` is true only for a cache made by `createCompactHtmlCache()`, also one from another copy of the module. When a page is stored in memory and a limit is reached, the least recently used pages are evicted.

## Which requests use it

Only requests that Marque may optimize: a plain `GET` from a known AI reader, for an enrolled path, without a query string, credentials, preview or framework headers, `Range`, or `no-transform`. All others go to the origin and neither read nor change the cache, so a signed-in visitor's private page never affects the public one.

- **Pages are kept apart by scheme, host, port and path.** A request whose `Host`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Forwarded-Port` or `Forwarded` disagrees with its URL, or lists several hops, bypasses the cache. So does one where any of these is longer than 2048 characters, the same limit as for [`Accept-Encoding`](#uncompressed-fetches). `Host` must spell the host as the URL does, apart from case, a default port and zeros in an IPv6 address: `127.1` is not `127.0.0.1`.
- **Headers that may change the page's host, scheme, URL or method bypass the cache**, whatever their value: any `X-Forwarded-*` other than `For`, `Host`, `Proto` and `Port` (such as `X-Forwarded-Prefix`), and `X-Host`, `X-Original-Host`, `X-Original-URL`, `X-Original-URI`, `X-Rewrite-URL`, `Front-End-Https`, `X-Url-Scheme`, `X-HTTP-Method-Override`, `X-Method-Override` and `X-HTTP-Method`. `X-Forwarded-For` does not affect caching.
- **The origin sees the same request as with the cache off, with two exceptions.** The cache adds `If-None-Match` when it revalidates a page, and it asks for an uncompressed page ([below](#uncompressed-fetches)).
- **`loadPage` comes first.** A page it returns is never stored, and a stored page never replaces it. When it returns `null` or `undefined`, the handler fetches the page and the cache works as usual.
- **A page with a [configured action](./README.md#opt-in-site-actions-dynamic-routes) never uses the cache.** For the exact paths in `actions`, each request loads the page again, and nothing is read, stored, renewed, dropped or shared between waiting requests. An entry stored before you configured the action stays as it is until it expires, so removing the action needs no purge. Other enrolled paths are cached as before.

### Uncompressed fetches

Every fetch the cache makes for a page it may store sends `Accept-Encoding: identity`: the first fetch, the revalidation with `If-None-Match`, and the full fetch after an unusable `304`. Some origins and CDNs, Vercel among them, weaken the `ETag` of a compressed `200` to `W/"abc"` but send the strong `"abc"` on its `304`. The two never match, so every revalidation would end in a second, full fetch.

The reader's own `Accept-Encoding` goes to the origin unchanged when:

- `cache` is off, or the request does not use it: `no-store`, a condition such as `If-None-Match`, `Range`, credentials, a query string, `no-transform`. `loadPage` also receives it unchanged.
- it refuses an uncompressed page (`identity;q=0`, or `*;q=0` without `identity`), or is malformed, contradictory or longer than 2048 characters.
- `requestIdentityEncoding` is `false`. Choose this if smaller transfers from the origin matter more to you than reusing pages after a `304`.

Responses to readers do not change, and a `304` must still meet [every condition below](#what-a-usable-304-needs).

## What is stored, and for how long

The origin's response must be a `200` that core can optimize, with `Cache-Control: public` or a positive `s-maxage`. It is not stored if any of these apply:

- `private`, `no-store` or `no-transform` in `Cache-Control` or a CDN header such as `CDN-Cache-Control`
- `Set-Cookie`, `Clear-Site-Data`, `Signature`, `Signature-Input` or `WWW-Authenticate`
- a malformed or contradictory `Cache-Control`, `Age` or `Date`
- a nonce in `Content-Security-Policy`, `Content-Security-Policy-Report-Only` or `Link`. The reader still gets the policy, on every request
- an unsafe `Vary` ([below](#vary-and-variants))

The lifetime is `s-maxage`, else `max-age`, else `Expires` minus `Date`. The time already spent, from `Age`, `Date` and the response delay, is subtracted, and `maxTtlMs` caps the rest. There is no guessed lifetime.

`CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control`, `Vercel-CDN-Cache-Control`, `Surrogate-Control` and `Edge-Control` can shorten the lifetime or force revalidation, never extend it. `Edge-Control` has its own syntax, so a page with a directive the cache does not know, such as `cache-maxage=10m`, is not stored.

### When a page expires

| Page | While fresh | After that |
| --- | --- | --- |
| Lifetime and `ETag` | Served from the cache | Revalidated with `If-None-Match` for up to `maxStaleRevalidateMs`, then evicted |
| Lifetime, no `ETag` | Served from the cache | Evicted on the next request and fetched again without a condition |
| `ETag` with `max-age=0`, `no-cache` or no lifetime | Never fresh | Revalidated on every request |
| No `ETag` with `max-age=0`, `no-cache` or no lifetime | Not stored | Fetched every time |

Only an `ETag` is used to revalidate. `Last-Modified` has a resolution of one second, so two versions published within the same second look the same. The cache never sends `If-Modified-Since`.

There is no `stale-while-revalidate` or `stale-if-error`. If revalidation returns an error status or fails, the reader gets that result and the expired page is dropped.

### What a usable `304` needs

A `304` renews the stored page only when all of these hold:

- `ETag` is present and identical to the stored one, including any `W/` prefix.
- `Cache-Control` is present and valid, with `public` or a positive `s-maxage` and without `private`, `no-store` or `no-transform`. **An `ETag` alone is not enough.**
- CDN headers, `Age` and `Date` pass the same checks as on a `200`.
- `Vary` names the same headers as the stored page. If the page had a `Vary`, the `304` must repeat it.
- None of `Set-Cookie`, `Clear-Site-Data`, `Signature`, `Signature-Input` or `WWW-Authenticate` is present.
- `Content-Security-Policy`, `Content-Security-Policy-Report-Only` and `Link` hold no nonce.
- `Content-Type`, if present, is UTF-8 `text/html`.
- The page with its updated headers still fits `maxEntryBytes`.

The `304` then sets a new lifetime and updates the repeated headers it carries. Headers it omits are kept.

That includes the stored page's CDN headers ([RFC 9111 §3.2](https://www.rfc-editor.org/rfc/rfc9111#section-3.2)). If the `200` had `CDN-Cache-Control: no-cache` or `max-age=5`, a `304` without that header does not relax it. Only a `304` that carries the same header again replaces it.

If any condition fails, every variant of the page is dropped and the page is fetched once more without `If-None-Match`. The same single fetch happens when the page was purged, evicted or replaced by a newly fetched one while the `304` was on its way, even if the new one has the same `ETag`. If the origin answers a fetch that had no condition with `304`, there is no page to serve, and the reader gets `502 Bad Gateway`.

## `Vary` and variants

| `Vary` name | Effect |
| --- | --- |
| `Accept-Encoding` | Ignored. The stored page is decoded UTF-8, the same for every encoding |
| `Accept`, `Accept-Language` | One variant per exact value, without surrounding whitespace. Case matters, and an absent header differs from an empty one |
| Names in `absentOnlyVaryHeaders` | Accepted without extra variants. A request that carries one never uses the cache. `createHandler` sets this to `FRAMEWORK_HEADERS`, the Next.js request headers |
| `*`, `Cookie`, `Authorization`, `User-Agent` and any other name | Not stored, and earlier variants of the page are dropped |

A page that varies by `Cookie` or `User-Agent` is personalised, and one that varies by an unknown header may be. An earlier copy cannot be trusted either.

## Headers on reused pages

A reused page carries only `Cache-Control: private, no-store`, `Vary` with `User-Agent` added, and those of the following that the origin sent:

`Content-Type`, `Content-Language`, `X-Robots-Tag`, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Strict-Transport-Security`, `Permissions-Policy`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Embedder-Policy`, `Cross-Origin-Resource-Policy`, `Link`, `Content-Security-Policy`, `Content-Security-Policy-Report-Only`, and your `extraReplayHeaders`.

Everything else is left out, including `Set-Cookie`, request and trace IDs, `Server-Timing`, `Date`, validators and cache-status headers.

## Concurrent requests

Requests for the same page that arrive while it is being fetched wait for that fetch, up to `maxCoalescedWaiters`. They share only a page that was stored. If the fetch ends in an error, a private page or anything else that cannot be stored, each of them fetches for itself. Requests that differ in `Accept` or `Accept-Language` never share a first fetch. Instances do not wait for each other, even with a shared store.

Requests do not wait for each other when the page is never fresh (`max-age=0` or `no-cache`) or when the readers themselves ask for revalidation. Each sends its own `If-None-Match`, and each usable `304` is answered with the stored page, without another full fetch. The headers of the latest request's `304` win, even when an earlier request's `304` arrives after it. If the page is purged, evicted, replaced by a newly fetched one or withdrawn by the origin in the meantime, the requests still waiting for a `304` fetch it in full.

At most `maxInflight` fetches can be waited for at a time. Fetches beyond that still run and can store their page, but nobody waits for them.

## Purge a page

```js
cache.invalidate("https://example.com/pricing"); // one page, all variants; returns how many entries were removed
cache.invalidatePath("/pricing");                // this path on every origin; returns the same count
cache.clear();                                   // everything
```

A purge also covers fetches already under way: they serve their own reader and store nothing.

**In memory** (`cache: true`, or no `store`), the calls take effect and return at once. **Each call affects only the instance that runs it.** Other instances keep their copy until it expires, so choose `maxTtlMs` as the longest delay you accept after a change, or redeploy.

**With a shared store or a `frontCache`**, the calls return promises and affect every instance with the same `namespace` and `version`. `await` them: a rejected promise means that the store was not purged, and then only this instance stops using the old pages. When `createHandler` made the cache from options, purge through one of your own with the same `store`, `namespace` and `version`:

```js
const cache = createCompactHtmlCache({ store, version: process.env.VERCEL_DEPLOYMENT_ID });
await cache.invalidatePath("/pricing");
```

Reader requests can also refresh or drop a page, on this instance or, with a shared store, on all of them:

- **`Cache-Control: no-cache` or `max-age=0`, or `Pragma: no-cache`** asks the origin again even while the page is fresh. `max-age=<n>` and `min-fresh=<n>` do so when the stored page does not meet them. Such a request does not by itself drop a page that is still fresh. If its fetch fails, that reader gets the error and the others keep the page until it expires.
- **`Cache-Control: no-store`** gets the origin's answer, which is never stored. Once it is answered, fetches of the same variant sent before it are not stored either, because they may bring an older version. A revalidation of the same `ETag` still counts.
- **`If-None-Match`, `If-Modified-Since`, `If-Match` and `If-Unmodified-Since`** go to the origin as sent, and its `304` or `412` comes back unchanged.

If the origin's answer to a `no-store` or conditional request shows that the page is no longer public or has changed (an error status, `private`, `Set-Cookie`, another `ETag`), the stored page is dropped. Without an `ETag` on both, a new `200` cannot be shown to be the same page, so the older copy is dropped too. A changed page drops only the variant that the request selects, unless its `Vary` changed as well. A `304` or `412` drops it only if its headers contradict the stored page. An invalid `ETag`, or one that differs from the stored one even by its `W/` prefix, drops only the variant that the request selects. A failed `If-Match` alone drops nothing.

## Turn it off

Remove `cache`, or set it to `false` or `null`, and redeploy. Readers still get compact pages, optimized on each request. Pages in memory go with the instance. Pages in a shared store are no longer read, and you can remove them with `clear()` beforehand.

## Count what it does

`cache.stats()` returns a snapshot for this instance, at once and with any store:

| Field | Counts |
| --- | --- |
| `entries`, `bytes`, `urls` | What is stored now. `null` when the store cannot tell at once, as with a remote one |
| `inflight` | Fetches that others can wait for now, never above `maxInflight`. Fetches beyond the limit are not included |
| `hits` | Requests answered from the cache, including coalesced ones |
| `frontHits` | Those `hits` served from the `frontCache`, after the shared store confirmed the copy |
| `coalesced` | Those `hits` that waited for another request's fetch |
| `revalidated` | Requests answered by the stored page after a `304` |
| `misses` | Requests answered by a full fetch |
| `bypassed` | Requests that reached the cache but could not use it, such as `no-store` |
| `stored` | Pages stored after a full fetch |
| `revalidationReplaced` | Those `stored` that replaced an expired page after revalidation |
| `evicted` | Entries removed to stay within a limit, or because they expired and could not be revalidated |
| `invalidated` | Entries removed by a purge or because the origin withdrew them, as far as the store reports them |
| `storeErrors` | Store operations that failed, timed out or returned something unusable while a request was served. A purge you call reports its failure by rejecting instead |

The counters start at zero with the instance and survive `clear()`. Requests the handler passes straight through, such as those with credentials, pages from `loadPage`, and pages with a configured action never reach the cache and are not counted here, not even as `bypassed`.

For numbers across instances, use [response analytics](../../analytics/README.md). With `analytics` on, every reader request emits its own `marque.response.v1` event, including hits, `304` revalidations and coalesced requests. Each has that request's reader and time, `result: "compact"`, `reason: "optimized"`, and the sizes of the original page (`htmlBytesBefore`) and the compact one (`htmlBytesAfter`). Events do not say whether the page came from the cache. The `502` above is recorded as `upstream_5xx`.

## Use it in another adapter

Import `createCompactHtmlCache` from `@komodoinsure/marque/cache`, or from `cache/index.mjs` in a copied folder.

```js
const { response, rewritten, cacheStatus } = await cache.resolve({
  request,      // the reader's request; add canonicalUrl if request.url is not the public URL. Host must match it
  // Send these as If-None-Match and Accept-Encoding. null: leave the reader's own header as it is.
  fetchUpstream: ({ ifNoneMatch, acceptEncoding }) => fetchOriginal(request, { ifNoneMatch, acceptEncoding }),
  transform: async (page) => ({ response: await compact(page), rewritten: true }), // rewritten: false is never stored
});
```

`cacheStatus` is `hit`, `revalidated`, `miss` or `bypass`. Check that the request is from a reader and for an enrolled path before you call it: the cache checks neither.

## Limits

- Without a shared `store`, instances do not share pages or purges, and a cold start begins empty. Sites with little reader traffic then see few hits, because Vercel recycles idle instances.
- With one, every hit costs a round trip to the store, also with `frontCache`.
- Revalidation needs an `ETag`. A page without one is fetched in full each time it expires.
- Prebuilt sites (`prebuilt.mjs`) and `createMiddleware` do not use this cache.
