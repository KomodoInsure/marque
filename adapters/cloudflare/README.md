# Marque on Cloudflare Workers

**Before you start:** this adapter only works if your hostname is **already proxied by Cloudflare** (orange cloud in DNS). The Free plan is enough, and you don't need WAF rules, Cache Rules or any paid add-on. If the site is not on Cloudflare, don't move it here for Marque. Use [`adapters/static`](../static/) instead, or [`adapters/vercel`](../vercel/) if the site is hosted on Vercel.

The Worker runs only on the exact pages you enroll. When a user-initiated AI reader (`ChatGPT-User`, `Claude-User`, `Perplexity-User`) requests an enrolled public page, it gets compact HTML: the facts, links, tables and JSON-LD, without CSS, fonts or scripts. Everyone else gets your origin's response byte for byte, streamed straight through with no buffering. All decisions come from Marque core (`../../core/index.mjs`). This adapter only wires core into a Worker.

## Setup (about 5 minutes)

1. **Pick the pages.** Choose public pages that still read correctly with JavaScript *and* CSS turned off. Use exact paths only, such as `/pricing`. Wildcards and prefixes are not supported.
2. **Edit `wrangler.toml`.** Replace `kestrel.example` with your hostname and zone, and add one route per page:

   ```toml
   routes = [
     { pattern = "example.com/pricing", zone_name = "example.com" },
     { pattern = "example.com/guides/migration", zone_name = "example.com" },
   ]
   ```

   Never put `*` in a pattern. Every other path must go straight to your origin without touching the Worker.
3. **Set the same paths in the Worker.** Either edit `DEFAULT_PATHS` in `index.mjs`, or set a variable so the code stays unchanged:

   ```toml
   [vars]
   MARQUE_PATHS = "/pricing,/guides/migration"
   ```

   Entries with `*`, `?` or `#`, or without a leading `/`, are ignored rather than widened.
4. **Deploy** from a checkout of the whole repository, since the Worker imports `core/`:

   ```sh
   cd adapters/cloudflare
   npx wrangler deploy
   ```

The origin still has to send the page with `200`, `Content-Type: text/html`, `Cache-Control: public, ...` and no `Set-Cookie`. Anything else is passed through unchanged.

## Try it locally first (optional)

`wrangler dev` runs the Worker on Cloudflare's real `workerd` runtime. Always pass `--local-upstream`. Without it, `wrangler dev` rewrites every request to the host in your `routes`, so the Worker's `fetch()` goes to your **live production site**. Point it at a local copy of your site instead:

```sh
cd adapters/cloudflare
npx wrangler dev --local --ip 127.0.0.1 --port 8787 \
  --local-upstream 127.0.0.1:3000 --upstream-protocol http
curl -s -A "Claude-User/1.0" http://127.0.0.1:8787/pricing | wc -c   # compact page
```

Locally, pass-through responses arrive with `Transfer-Encoding: chunked` instead of `Content-Length`. That comes from `wrangler dev`'s local proxy. The bytes are unchanged, and the Worker itself still sees the origin's `Content-Length`. To check bundling without logging in, run `npx wrangler deploy --dry-run --outdir /tmp/marque-dist`.

## Verify: alternate browser and reader

Repeat this a few times to check that the shared cache never mixes the two versions. Every check sends a `GET` and prints only the headers (`-o /dev/null -D -`). Never use `curl -I`: it sends `HEAD`, which Marque always passes through untouched, so a reader `HEAD` shows the original headers even when optimization works.

```sh
URL=https://example.com/pricing

# Browser: the original page, cacheable exactly as your origin sent it.
curl -s -o /dev/null -D - -A "Mozilla/5.0 Chrome/131.0.0.0" "$URL" | grep -iE "^(cache-control|cf-cache-status|content-length)"

# Reader: compact page, never shareable.
curl -s -o /dev/null -D - -A "Claude-User/1.0" "$URL" | grep -iE "^(cache-control|vary)"
# expect: cache-control: private, no-store
#         vary: ..., User-Agent

# Browser again: still the original. It's a cache HIT, and the size matches the first request.
curl -s -o /dev/null -D - -A "Mozilla/5.0 Chrome/131.0.0.0" "$URL" | grep -iE "^(cache-control|cf-cache-status|content-length)"

# Compare bodies:
curl -s -A "Mozilla/5.0 Chrome/131.0.0.0" "$URL" | wc -c   # full page
curl -s -A "Claude-User/1.0" "$URL" | wc -c                 # smaller
curl -s -A "Claude-User/1.0" "$URL?x=1" | wc -c             # query string: full page
curl -s -A "Claude-User/1.0" -H "Cookie: a=b" "$URL" | wc -c # signed-in: full page
```

## Why the cache stays clean

- The Worker runs **in front of** Cloudflare's cache. Cloudflare never stores what the Worker returns. Only the Worker's `fetch()` subrequest to the origin goes through the cache, keyed by URL, so browsers and readers share one cached *origin* copy.
- The reader version is built fresh after the cache. It carries `Cache-Control: private, no-store`, and core strips `CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control`, `Vercel-CDN-Cache-Control`, `Surrogate-Control`, `ETag`, `Content-Length` and the other headers that describe the origin's bytes.
- The Worker always passes these requests through untouched: requests with credentials or sessions (`Authorization`, `Proxy-Authorization`, `Cookie`, `Cf-Access-Jwt-Assertion`, Poppy `Poppy-Session`), preview and draft requests (`X-Preview`, `X-Draft-Mode`, `X-Prerender-Revalidate`, `X-Vercel-Protection-Bypass`), framework navigation requests (`RSC`, `Next-Router-State-Tree`, `Next-Router-Prefetch`, `Next-Router-Segment-Prefetch`, `Next-Action`, `X-Nextjs-Data`, `X-Middleware-Subrequest`), all listed in core's `UNSAFE_REQUEST_HEADERS`, query strings, `Range`, and anything other than `GET`.

## Gotchas

- **Browser Cache TTL.** A zone-wide or Cache Rule **Browser Cache TTL** override can rewrite `Cache-Control` on responses, including the Worker's. Check that `curl -s -o /dev/null -D - -A "Claude-User/1.0" "$URL"` (a `GET`, not `-I`) still shows `private, no-store`. If it doesn't, exempt the enrolled paths from that override.
- **Never call `caches.default.put()`** with the optimized response, and never add the user-agent to `cf.cacheKey`. Cloudflare ignores `Vary: User-Agent`, so safety comes from the Worker sitting in front of the cache plus `no-store`, never from `Vary`.
- "Cache Everything" and Edge TTL rules only affect the origin subrequest, which is safe.
- If your origin itself serves different HTML to bots, those versions would mix under the URL cache key. Marque assumes one HTML for everyone.
- Workers Free allows about 10 ms of CPU per request. If a page goes over that, remove it from the route list. Don't widen routes.
- **Fail open.** The Worker calls `ctx.passThroughOnException()` first, so an unhandled exception sends the request on to your origin instead of an error page. Cloudflare doesn't document whether it also covers a CPU-limit error (1102). Don't rely on it for slow pages: drop them from the routes.

## Rollback (one step)

Delete the routes from `wrangler.toml` and run `npx wrangler deploy`, or remove the Worker entirely:

```sh
npx wrangler delete
```

Traffic goes straight to your origin again at once. Nothing was cached in the optimized form, so there is nothing to purge.

## Tests

```sh
node --test adapters/cloudflare/cloudflare.test.mjs
```

The tests run the shared Kestrel acceptance suite against real core. They also exercise the default Worker export on `/pricing`, check that the `wrangler.toml` routes equal the enrolled paths with no wildcards, check each bypass header, and verify the Worker's import graph uses Web APIs only. When `bun` is installed, they run the Worker under Bun as well.
