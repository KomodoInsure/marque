# Marque cache

`@komodoinsure/marque/cache` caches compact pages so repeat visits from an AI reader skip both the
origin fetch and another `optimize()` run. It uses standard Web APIs only, has no
dependencies, and isn't tied to a host. Pages stay in per-instance memory unless you pass
a shared store.

The origin's headers decide what is stored. A page is kept only when its own `Cache-Control`
says a shared cache may store it, and anything ambiguous is served without being stored. Once
a page expires, the origin has to confirm it with a `304` before it's served again. Origin
errors reach the reader.

| Import | What it is |
|---|---|
| `@komodoinsure/marque/cache` | The cache, its memory store and the front cache |
| `@komodoinsure/marque/cache/redis` | A store for Redis 6.2+ and Valkey. You pass in the client |

`@komodoinsure/marque/cache` never imports the Redis store. On Vercel and Next.js, turn the cache on with
the `cache` option of `createHandler`. The [Vercel cache guide](../adapters/vercel/CACHE.md)
in the [source archive](../README.md#package-and-source-guides) covers the caching rules
and every option of `createCompactHtmlCache()`.

## Use it in your own handler

Create one cache per server instance, at module scope. `upstream` is your existing function
that returns the original page:

```js
import { optimize, shouldOptimize } from "@komodoinsure/marque";
import { createCompactHtmlCache } from "@komodoinsure/marque/cache";

const paths = ["/pricing"];
const cache = createCompactHtmlCache({ maxTtlMs: 60_000 });

export function createHandler(upstream) {
  return async function handle(request) {
    if (!shouldOptimize(request, paths)) return upstream(request);
    const { response } = await cache.resolve({
      request,
      fetchUpstream: ({ ifNoneMatch, acceptEncoding }) => {
        const headers = new Headers(request.headers);
        if (ifNoneMatch !== null) headers.set("if-none-match", ifNoneMatch);
        if (acceptEncoding !== null) headers.set("accept-encoding", acceptEncoding);
        return upstream(new Request(request, { headers }));
      },
      transform: async original => {
        const response = await optimize(request, original, paths);
        return { response, rewritten: response !== original }; // only a rewritten page is stored
      },
    });
    return response;
  };
}
```

**Keep the `shouldOptimize` check first.** `cache.resolve()` checks neither the `User-Agent`
nor your enrolled paths, so without it a browser could get a cached compact page.

Readers always get `Cache-Control: private, no-store`, so no cache outside yours keeps the
compact page.

### With Markdown

If your `transform` calls `optimize()` with `markdown: true`, create the cache with
`markdown: true` as well. If you also pass `markdownForReaders: true` to `optimize()`,
pass `markdownForReaders: true` to the cache too. Both are off by default. **This cache only ever holds HTML:**

- A request whose `Accept` prefers Markdown bypasses the cache. With `markdownForReaders: true`,
  a named reader whose `Accept` does not explicitly refuse Markdown (`text/markdown;q=0` or
  malformed) also bypasses the cache. Bypassed requests read, store and purge nothing, and
  do not wait for or share another request's fetch.
- A Markdown page from `transform` is served but never stored; a stored HTML page stays if its ETag still matches and is superseded if the origin sent a newer version.
- Pages stored before you turned the option on are safe to keep. They still go only to readers
  that take HTML, now with `Accept` in `Vary`.

`Accept` is read by core's `prefersMarkdown()` and `rejectsMarkdown()` (`core/negotiation.mjs`).

### One cache per format

To keep Markdown as well, use two caches that each hold exactly one format:

```js
import { prefersMarkdown } from "@komodoinsure/marque";

const version = process.env.DEPLOYMENT_ID;
const htmlCache = createCompactHtmlCache({ representation: "html", namespace: "html", version });
const markdownCache = createCompactHtmlCache({ representation: "markdown", namespace: "markdown", version });

const cacheFor = request => (prefersMarkdown(request.headers.get("accept")) ? markdownCache : htmlCache);
```

- **You choose the cache.** No request bypasses it because of its `Accept`. Send it only
  requests for which `transform` makes that format, or a reader gets the other one.
- **The page must say what it is.** Only a page whose `Content-Type` is `text/html` or
  `text/markdown`, in UTF-8, is stored. One in any other format is served, not stored.
- **Give each format its own `namespace`.** Pages of the wrong format are never served, but
  two caches that share a scope keep replacing each other's.
- `representation` cannot be combined with `markdown: true`.
- **It starts empty.** A cache with `representation` does not use pages stored without it.
  It fetches them again.
- Markdown is stored with the `Link` and `X-Robots-Tag` made for it. If a `304` carries either
  header with a value other than the stored one (even the origin's unchanged one when core
  added to it), the page is fetched again in full. For Markdown, have the origin omit them
  from its `304`s.

### What `resolve()` returns

| Field | Meaning |
|---|---|
| `response` | The answer for the reader |
| `rewritten` | Whether it is a page your `transform` made, now or earlier |
| `cacheStatus` | `hit`, `revalidated` (a `304` confirmed the page), `miss` or `bypass` |
| `decision` | What `transform` returned as `decision`, or `null` for a page from the cache |
| `htmlBytesBefore`, `htmlBytesAfter` | Size of the original and of the page, or `null` when unknown |
| `deliveredActions` | The [actions in the page](#pages-with-actions), `[]` for none |
| `coalesced` | `true` for a hit that waited for another reader's fetch |
| `preloaded` | `true` for the one answer that first confirmed a [preloaded page](#preload-a-new-instance) |

### Pages with actions

If your pages carry [declared actions](../core/README.md#declared-actions-actions), let
`transform` report which ones. The cache then keeps that list with the page, and
`resolve()` returns it for every reader who gets the page:

```js
transform: async original => {
  const deliveredActions = [];
  const response = await optimize(request, original, paths, {
    actions,
    url: "https://example.com/pricing",
    onActionDelivery: action => deliveredActions.push(action),
  });
  return { response, rewritten: response !== original, deliveredActions };
},
```

- **At most 8**, each exactly `{ endpoint, format }`. `endpoint` is a path of up to 255
  characters without query, dot segments or duplicates. `format` is the page's own.
- **A list that breaks these rules is dropped.** The page is then served with
  `deliveredActions: []`, and not stored.
- The list is frozen and never becomes a response header.
- **Change `version` when the actions change**, and when you start to report them. Otherwise
  a page stored earlier keeps its old actions, or reports none.

### In memory

Without a `store`, everything about the cache takes effect at once:

```js
cache.invalidate("https://example.com/pricing"); // one page, all variants; returns how many entries went
cache.invalidatePath("/pricing");                // this path on every origin
cache.clear();                                   // everything
cache.stats();                                   // counters, plus entries, bytes and urls
```

A purge also stops fetches already under way from storing their page. It reaches **only the
instance that runs it**.

With a shared store, the three purges return promises, which you must await. They reject
when the store did not take the purge. `stats()` stays synchronous, and reports sizes the
store does not know as `null`.

### Preload a new instance

A new instance starts empty. `exportPreload()` turns a stored page into plain JSON, and
`importPreload()` puts it into another cache, for example from a file you deploy:

```js
const cache = createCompactHtmlCache({
  version: process.env.DEPLOYMENT_ID,
  maxStaleRevalidateMs: 7 * 24 * 60 * 60 * 1000, // usable for a week
});

// While building, after resolve() has stored the page:
const artifact = await cache.exportPreload("https://example.com/pricing"); // null if there is nothing to export
await writeFile("pricing.json", JSON.stringify(artifact));

// In each new instance, before its first request:
const { imported, skipped, reason } = await cache.importPreload(JSON.parse(await readFile("pricing.json", "utf8")));
```

- **A preloaded page is never served before the origin confirms it** with a `304`, whatever
  its age. This saves the download and the `optimize()` run, not the trip to the origin. If
  the page has changed, the reader gets the new one from the same request.
- **Import only what you trust like your own code.** The checks show that an artifact is well
  formed, not who made it.
- **In memory only.** With any other store or a `frontCache`, both calls reject with a
  `TypeError`.
- **Create both caches with the same options.** `namespace`, `version` and format must match.
  `maxStaleRevalidateMs` counts from the origin's answer, and the shorter one applies.
- Only pages with an `ETag` and a `Content-Type` can be exported. Name the exact URL, without
  query or fragment. Its variants come along, up to `maxVariantsPerUrl`.
- **Readers who arrive together share the first `304`** if it makes the page fresh. Otherwise,
  and with `maxTtlMs: 0` or `coalesce: false`, each of them asks the origin.
- If the first answer from the origin is an error, the reader gets it, and the preloaded page
  is dropped.
- Imported pages count towards the memory limits, and can push out the least recently used.
- Call `importPreload()` where the host has random numbers and a real clock. Some hosts have
  neither at module scope.

`importPreload()` never throws for a bad artifact. It imports nothing, and `reason` says why:

| `reason` | Meaning |
|---|---|
| `invalid_artifact`, `invalid_entry` | Not what `exportPreload()` returns, or changed since |
| `scope_mismatch` | Another `namespace` or `version` |
| `representation_mismatch` | Another format |
| `origin_not_allowed` | Not in `allowedOrigins` |
| `too_many_variants`, `too_large` | Over the limits of this cache |
| `expired` | Older than `maxStaleRevalidateMs` |
| `invalidated` | This cache had a purge of the page, its path or everything. Import before you purge |
| `outdated` | This cache already has the page, or a newer answer about it |

## Share pages through Redis or Valkey

```js
import { createClient } from "redis";
import { createCompactHtmlCache } from "@komodoinsure/marque/cache";
import { createRedisCacheStore } from "@komodoinsure/marque/cache/redis";

const client = createClient({ url: process.env.MARQUE_CACHE_REDIS_URL, disableOfflineQueue: true });
client.on("error", () => console.warn("marque cache: Redis connection failed")); // without this, Node exits
await client.connect();

const cache = createCompactHtmlCache({
  store: createRedisCacheStore({ client }),
  frontCache: true,
  version: process.env.DEPLOYMENT_ID,
  onStoreError: ({ op, reason }) => console.warn("marque cache", op, reason),
});

await cache.invalidate("https://example.com/pricing"); // holds for the next request on every instance
```

Marque does not install, connect or close a client. Pass exactly one of these:

| Option | Accepts |
|---|---|
| `client` | node-redis: `createClient`, `createClientPool`, `createSentinel` (also a client leased with `sentinel.acquire()`) or `createCluster` |
| `client` | ioredis: `Redis` or `Redis.Cluster` |
| `sendCommand` | Any other client, as `(args: string[]) => Promise<reply>`. Pass a bare function here, not as `client` |

**Your own `sendCommand` must pass Redis errors on.** Scripts run with `EVALSHA`, and the store
falls back to `EVAL` when the server does not know one. For that, reject with an error whose
message contains `NOSCRIPT`, or return such an `Error`.

The server user needs `EVALSHA`, `EVAL` and the hash and expiry commands inside scripts, on
keys under your `keyPrefix`. Nothing else is ever sent: no `KEYS`, `SCAN` or `FLUSHDB`.

### Options

| Option | Default | Meaning |
|---|---:|---|
| `keyPrefix` | `marque:cache` | Start of every key: letters, digits, `.`, `_`, `:` and `-` |
| `maxEntryBytes` | 524288 | Largest entry |
| `maxVariantsPerUrl` | 4 | Variants of one URL, 1 to 32 |
| `maxTtlMs` | 3900000 (65 min) | Longest life of a page's key |
| `generationTtlMs` | 4200000 (70 min) | How long purges are remembered after the last write or purge |
| `operationTimeoutMs` | 500 | One operation, including a retry after `NOSCRIPT` |
| `namespace`, `version` | `default`, `1` | Scope for calls you make on the store yourself. The cache passes its own |
| `now` | `Date.now` | The same clock as the cache's, for tests |

- **The cache's own limits apply too**, and the smaller one wins. The default `maxTtlMs`
  just covers the cache's 5 minutes of freshness plus 1 hour for revalidation. Raise it if
  you raise those.
- **Your own `generationTtlMs`** (1000 or more) is used as given when it is at least as long as
  the life of the page being written. For a page that lives longer, the generation key is kept
  until after that page expires, plus a safety margin.
- **The cache's `storeTimeoutMs`** (default 250 ms) is one request's total wait for all its
  store calls, not counting the origin fetch or the transform. If a miss uses it up, the page
  is still served from the origin, but may not be cached. `operationTimeoutMs` limits each
  Redis call, including the purges you call directly.

### Memory is up to the server

**Marque limits each page, not their number.** It caps the variants per URL, the size of
each entry and the life of every key. How much all pages may use together is up to the
server's `maxmemory` and its eviction policy, such as `allkeys-lru` or `volatile-lru`. Set
both. Every key Marque writes expires, so either policy works.

Besides the pages, each scope has one *generation* hash of at most 771 small fields, however
many URLs you store or purge: 256 purge counters for URLs, 256 for paths, 256 marks for the
newest write to a URL, and 3 for the whole scope. URLs share the counters, so a purge can
occasionally drop an unrelated page too.

If Redis evicts:

- **the generation hash**, everything stored in that scope counts as gone, and so do writes
  still under way. The next fetch starts a new generation with a random seed.
- **a page**, it is fetched again. The write marks outlive it, so a slower fetch that began
  earlier cannot put an older version back, and the same goes for a page that expired. URLs
  share the marks too: a cold URL has a 1 in 256 chance of sharing one with a URL that was
  just written, and its page may then not be stored until the next request. That costs a
  miss, never a stale page.

### Keep an analytics queue somewhere else

This cache is disposable and needs eviction turned **on**. A
[durable analytics queue](../analytics/QUEUE.md) must never lose an entry and needs
`maxmemory-policy noeviction`. The policy holds for a whole server, so another key prefix or
database number is not enough. **Run two servers:**

```js
const cacheClient = createClient({ url: process.env.MARQUE_CACHE_REDIS_URL, disableOfflineQueue: true }); // allkeys-lru, no persistence
const queueClient = createClient({ url: process.env.MARQUE_QUEUE_REDIS_URL, disableOfflineQueue: true }); // noeviction, appendonly yes
// Connect both and handle their "error" events, as above.

const store = createRedisCacheStore({ client: cacheClient });
const queue = createRedisQueue({ client: queueClient }); // from @komodoinsure/marque/analytics/redis
```

### Redis Cluster

All keys of one `namespace` and `version` carry the same hash tag, such as
`marque:cache:{default_1_…}:g`, so every script stays within one slot. One scope therefore
lives on one shard. Use several namespaces to spread several sites.

Every command goes to the primary, also those that only read, because a replica may not know
of a purge yet. The store does this itself for node-redis. ioredis does it by default, so
leave `scaleReads` at `master`. Your own `sendCommand` must do the same.

### Front cache

`frontCache: true` also keeps copies in each instance's memory. **The shared store confirms
each copy before every use**, so this saves transferring the page, not the round trip. A
purge or a newer page from any instance holds for the very next request on all others. If the
store cannot confirm a copy, the copy is dropped and the page comes from the origin.

Pass memory limits instead of `true` to size it: `frontCache: { maxEntries: 32 }`.

### Keep deployments and sites apart

Caches share pages only when both `namespace` and `version` are equal. Set `version` to the
deployment, so that a new one starts empty and pages made by older code are never served.
Set `namespace` per site or environment. Old pages expire on their own.

### When the store fails

A store that is down, slow or returns something unusable costs a trip to the origin, never an
error for the reader. `stats().storeErrors` counts it, and `onStoreError` gets `{ op, reason }`
without a URL or an error text. A purge you call rejects instead, with a `code` such as
`timeout`, `unavailable` or `OOM`.

When a page changes or is purged while the store is unreachable, **this instance** remembers
it, and serves that URL from the origin. Once the store is back, it repeats the purge before
using the store for that URL again.

- **Only a purge that the store confirms ends this, never the passing of time.** Other
  instances may keep pages for longer, or have a clock that differs.
- **The memory it takes is bounded.** After 256 URLs or 256 paths, one record for the whole
  scope replaces them, and the instance then clears the scope once the store is back.
- **The repeat waits for a request** for one of the pages concerned, on this instance. If the
  instance stops before that, the purge is lost.

**During an outage or partition, no instance can tell the others.** One that still reaches the
store, or that starts later, can serve the old page until it expires. So:

- keep the cache's `maxTtlMs` as short as the longest delay you accept,
- purge again after recovery, and check that the promise resolves,
- or deploy with a new `version`.

A failover to a replica that lags behind can lose the last purges in the same way. Purge again
after one.

## Write your own store

A store is an object with five asynchronous methods. `scope` is `{ namespace, version }`, and
nothing may ever be shared between two scopes.

| Method | Does |
|---|---|
| `getUrl(url, { scope, pathname, varyValues, nowMs })` | Returns `{ entries, token }`: the stored variants of a page. May leave out those `varyValues` does not select |
| `put(entry, { scope, token, maxVariantsPerUrl, maxEntryBytes })` | Stores a page. Returns `{ stored: true }`, or `{ stored: false, reason }` |
| `invalidateUrl(url, { scope, pathname, token })` | Forgets a page. Returns how many entries, or `null`. `token` is optional, see below |
| `invalidatePath(pathname, { scope })` | Forgets a path on every origin. Returns how many entries, or `null` |
| `clear({ scope })` | Forgets the scope |

`token` is yours: it comes back to `put` unchanged. Use it to refuse a page that was purged
since, with the reason `invalidated`. Entries read back are checked as strictly as a new page.

**Give back every field of an entry**, also one you do not know. `formatVersion` is `1`, or `2`
for a page with actions or from a cache with `representation`. Those have two more fields,
`representation` and `deliveredActions`. Releases that only know `1` ignore them.

`invalidateUrl` and `supersede` get a `token` when the reason is an answer from the origin: it is
the one `beginFetch` gave that fetch. If the page was purged since, leave what was stored after
the purge alone, and report `0`. Without a `token`, always purge.

Apart from `order`, a `beginFetch` token may hold anything. Optionally, four plain properties keep a
slow fetch from before a purge from stopping newer ones. The cache uses them only when all four are
there:

- `seed`: a non-empty string that changes when the store loses its bookkeeping and counts from the
  start again,
- `c`, `p` and `u`: non-negative integers that grow when the scope, the path or the URL is purged.

With these five alone, instances agree only roughly: which page is newer depends on their
clocks. For full coherency, add:

| Method | Adds |
|---|---|
| `beginFetch(url, { scope, pathname })` | One order for all fetches. Returns the token, with an increasing integer `order` |
| `renew(entry, { …, expectedLineageId, expectedEtag, baseOrder })` | Replaces an entry after a `304`, only if it still is the one confirmed |
| `supersede(url, { …, token, varySignature, variantKey, etag, order })` | Drops, and keeps out, pages older than an answer that was not stored |
| `validate(url, { …, variantKey, token, lineageId, order, nowMs })` | Whether a copy is still current: `{ valid }`. `frontCache` needs it |
| `deleteEntry(url, variantKey, { scope, lineageId, order })` | Deletes one variant instead of the whole page |

`stats()` is optional and may return `{ entries, bytes, urls }`. The Redis store returns `null`:
counting would mean looking at every key.

[`memory.mjs`](./memory.mjs) is the reference. Test yours with the suite that the memory and
Redis stores pass, from a source checkout. It is not in the npm package:

```js
import { runCacheStoreConformanceTests } from "./cache/conformance.mjs";

runCacheStoreConformanceTests({
  name: "my store",
  supportsCoherency: true, // false for the five methods alone
  createHarness: async () => ({ store: await openEmptyStore() }), // add createSecondStore for a second connection
});
```

## Run the tests

`npm test` needs no server. It runs the Redis store's real scripts in a small simulator.

The live tests are opt-in and start a server of their own on a free local port:

```sh
node --test cache/redis-live.mjs
MARQUE_REDIS_BIN=valkey-server MARQUE_NODE_REDIS_MODULE=./node_modules/redis node --test cache/redis-live.mjs
```

| Variable | Meaning |
|---|---|
| `MARQUE_REDIS_BIN` | Server to start, a name or a path. Default `redis-server` |
| `MARQUE_NODE_REDIS_MODULE` | Connect with node-redis from this package folder or file. Default: a small built-in client |
| `MARQUE_REDIS_URL` | Use this running server instead, as `redis://host:port`. Only keys under a random `marque-live-…` prefix are touched, and they are deleted at the end |
