# Marque on Cloudflare Workers

Use this adapter only when your hostname is already proxied by Cloudflare (orange cloud in DNS). The Workers Free plan is enough, with no WAF rules, Cache Rules, or paid add-ons. If your site runs outside Cloudflare, keep it there and use [`adapters/static`](../static/), [`adapters/vercel`](../vercel/), or [`adapters/aws`](../aws/).

The Worker runs only on the exact paths you enroll. When a user-initiated AI retrieval reader (`ChatGPT-User`, `Claude-User`, or `Perplexity-User`) requests an enrolled public page, it receives compact HTML with facts, links, tables, and JSON-LD intact and CSS, font preloads, comments, and non-JSON-LD scripts removed. For every other request, the Worker passes your origin's response through without buffering. All matching and transformation live in [`core/index.mjs`](../../core/index.mjs).

## Setup

1. **Choose exact paths to enroll.** Pick public pages whose HTML still tells the truth with JavaScript and CSS disabled. Wildcards and prefixes are unsupported. Run the raw-response check in [`core/README.md`](../../core/README.md#checking-a-page-before-enrolling) before enrolling a page.

2. **Edit `wrangler.toml`.** Replace `kestrel.example` with your hostname and zone, listing one exact route per enrolled page.

   ```toml
   routes = [
     { pattern = "example.com/pricing", zone_name = "example.com" },
     { pattern = "example.com/guides/migration", zone_name = "example.com" },
   ]
   ```

   Keep `*` out of every route pattern so all other paths go directly to your origin without invoking the Worker.

3. **Configure the same paths for the Worker.** Update `DEFAULT_PATHS` in `index.mjs`, or set `MARQUE_PATHS` in `wrangler.toml` to keep code untouched.

   ```toml
   [vars]
   MARQUE_PATHS = "/pricing,/guides/migration"
   ```

   Entries containing `*`, `?`, `#`, whitespace, or missing a leading `/` are dropped and never widened.

   Optionally set `MARQUE_READER_NO_TRANSFORM = "true"` in the same `[vars]` block to send generated reader HTML with `Cache-Control: private, no-store, no-transform`. It is off by default and only the exact string `"true"` turns it on. Browser responses and every pass-through response are never changed. See the RUM caveat below before enabling it.

4. **Deploy** from a checkout of the full repository because the Worker imports `../../core/index.mjs`.

   ```sh
   cd adapters/cloudflare
   npx wrangler deploy
   ```

Your origin still must return HTTP `200`, `Content-Type: text/html`, `Cache-Control: public`, and no `Set-Cookie`. Any other response passes through unchanged.

## Local testing

`wrangler dev` runs the Worker on Cloudflare's `workerd` runtime. Always pass `--local-upstream` so `wrangler dev` points at a local copy of your site. Without `--local-upstream`, `wrangler dev` rewrites requests to the host in your `routes` and sends `fetch()` to live production.

```sh
cd adapters/cloudflare
npx wrangler dev --local --ip 127.0.0.1 --port 8787 \
  --local-upstream 127.0.0.1:3000 --upstream-protocol http
curl -s -A "Claude-User/1.0" http://127.0.0.1:8787/pricing | wc -c   # compact page
```

Under local `wrangler dev`, the local dev proxy replaces `Content-Length` with `Transfer-Encoding: chunked` on pass-through responses. The body bytes stay unchanged and the Worker still receives the origin's `Content-Length`. Check bundling offline without logging in by running `npx wrangler deploy --dry-run --outdir /tmp/marque-dist`.

## Verify with alternating browser and reader requests

Repeat this sequence to confirm that Cloudflare's cache never mixes the browser and reader copies. Every command below sends `GET` and prints headers with `-o /dev/null -D -`. Avoid `curl -I` because it sends `HEAD`, which Marque always passes through untouched.

```sh
URL=https://example.com/pricing

# Browser gets the original page, cacheable as sent by the origin.
curl -s -o /dev/null -D - -A "Mozilla/5.0 Chrome/131.0.0.0" "$URL" | grep -iE "^(cache-control|cf-cache-status|content-length)"

# Reader gets the compact page with cache-control: private, no-store and User-Agent in Vary.
curl -s -o /dev/null -D - -A "Claude-User/1.0" "$URL" | grep -iE "^(cache-control|vary)"

# Browser again still gets the original page (cache HIT, same size as the first request).
curl -s -o /dev/null -D - -A "Mozilla/5.0 Chrome/131.0.0.0" "$URL" | grep -iE "^(cache-control|cf-cache-status|content-length)"

# Compare response bodies.
curl -s -A "Mozilla/5.0 Chrome/131.0.0.0" "$URL" | wc -c   # full page
curl -s -A "Claude-User/1.0" "$URL" | wc -c                 # smaller
curl -s -A "Claude-User/1.0" "$URL?x=1" | wc -c             # query string passes through
curl -s -A "Claude-User/1.0" -H "Cookie: a=b" "$URL" | wc -c # signed-in request passes through
```

## How the cache stays clean

- The Worker runs in front of Cloudflare's cache. This setup assumes output caching stays off for the Marque Worker, whatever the zone's own CDN settings are. Then only the Worker's `fetch()` subrequest to the origin uses Cloudflare's cache (keyed by URL), so browsers and readers share one cached origin copy. See [Workers cache](https://developers.cloudflare.com/workers/cache/) and [how Workers interact with the cache](https://developers.cloudflare.com/cache/interaction-cloudflare-products/workers/).
- Each reader copy is generated fresh after the cache with `Cache-Control: private, no-store` and `Vary: User-Agent` appended. Core removes `CF-Cache-Status`, `CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control`, `Vercel-CDN-Cache-Control`, `Surrogate-Control`, `Edge-Control`, `ETag`, `Content-Length`, and other stale headers from this transformed reader output only. The upstream subrequest's cache metadata is therefore never copied onto the rewritten `private, no-store` response, while pass-through browser responses keep their upstream `CF-Cache-Status`.
- Every request carrying credentials or sessions (`Authorization`, `Proxy-Authorization`, `Cookie`, `Cf-Access-Jwt-Assertion`, `Poppy-Session`), preview or draft headers (`X-Preview`, `X-Draft-Mode`, `X-Prerender-Revalidate`, `X-Vercel-Protection-Bypass`), framework navigation headers (`RSC`, `Next-Router-State-Tree`, `Next-Router-Prefetch`, `Next-Router-Segment-Prefetch`, `Next-Action`, `X-Nextjs-Data`, `X-Middleware-Subrequest`), query strings, `Range`, or any method other than `GET` passes straight through untouched. Core's `UNSAFE_REQUEST_HEADERS` owns the full list.

## Caveats

- A zone-wide or Cache Rule **Browser Cache TTL** override can rewrite `Cache-Control` both on cached origin HTML (changing `max-age`) and on Worker responses. Set Browser TTL to **Respect origin** (`browser_ttl` mode `respect_origin`) on any narrow Cache Rule, and exempt enrolled paths from zone-wide overrides, so the original `Cache-Control` and the reader `private, no-store` stay intact ([Cache Rules settings](https://developers.cloudflare.com/cache/how-to/cache-rules/settings/)). Confirm that `curl -s -o /dev/null -D - -A "Claude-User/1.0" "$URL"` returns `private, no-store`.
- Never store optimized responses with `caches.default.put()`, and never add `User-Agent` to `cf.cacheKey`. Cloudflare ignores `Vary: User-Agent`, so cache isolation relies on running the Worker in front of the cache together with `private, no-store`.
- Cache the origin subrequest only with narrowly scoped exact-path Cache Rules on approved public HTML. Never apply "Cache Everything" or other cache-all rules to dynamic, session, or credential paths.
- Cloudflare features that inject HTML after the Worker runs, such as Web Analytics or Real User Monitoring (RUM), change both the original and the compact bodies and break exact byte and SHA-256 verification. Turn off automatic HTML injection on just the staging hostname or test paths, for example with a Configuration Rule that enables **Disable Real User Monitoring (RUM)** (`disable_rum: true`, [Configuration Rules settings](https://developers.cloudflare.com/rules/configuration-rules/settings/)). Adding `Cache-Control: no-transform` to the source HTML is not a workaround, because Marque's core policy bypasses any response with `no-transform`.
- If you cannot add a narrowly scoped Configuration Rule, set the Worker variable `MARQUE_READER_NO_TRANSFORM = "true"` instead. It adds `no-transform` to generated reader HTML only, so browsers keep automatic analytics (RUM) while Cloudflare does not inject scripts into the reader copy. It is off by default, and the default reader `Cache-Control: private, no-store` is unchanged unless the value is exactly `"true"`. The tradeoff is that `no-transform` may also stop edge compression on that reader response, so compare wire sizes on the reader path before and after enabling it. Never put `no-transform` on the source HTML, because Marque bypasses any source response that carries it. While automatic analytics stay on for browser responses, any post-Worker change to browser HTML, even whitespace left around an injected script, makes the browser copy differ from the origin and can fail the strict byte checks in `verify.mjs`, so run pinned byte checks on a clean staging hostname or with an exact-path RUM exclusion.
- If your origin serves different HTML by `User-Agent`, those variants mix under the URL cache key. Marque assumes one shared origin HTML per enrolled URL.
- Workers Free allows roughly 10 ms of CPU time per request. Remove any page that approaches that budget from the route list without widening routes.
- The Worker calls `ctx.passThroughOnException()` before running any Marque code so an unhandled exception falls back to the origin. Cloudflare does not document whether `passThroughOnException()` covers CPU-limit errors (1102), so drop slow pages from your routes.
- See [`core/README.md`](../../core/README.md#user-agents) for provider bot documentation and traffic boundaries.

## Verification & staging runbook

`verify.mjs` checks the Worker without any dependencies (Node 22+). With no arguments it runs fully offline and makes no network requests.

```sh
node adapters/cloudflare/verify.mjs          # readable report
node adapters/cloudflare/verify.mjs --json   # machine-readable report
npm run verify:edge                          # same script, from the repository root
```

The offline run reports `mode: offline-simulation`. It drives the real Worker module against the offline Kestrel origin behind an in-memory shared cache, and checks cache isolation, content preservation, bypasses, rollback on the same cache, and `wrangler.toml` config. It is a local simulation, not evidence about the live Cloudflare CDN.

To check a real deployment, pass `--base-url` explicitly. The script reaches the network only when `--base-url` is given. Run one phase at each step of the rollout:

```sh
# 1. Before deploying (or with the Worker disabled): browser and reader get the same origin HTML.
node adapters/cloudflare/verify.mjs --base-url https://staging.example --phase before

# 2. With the Worker on: compact private reader HTML, untouched browser HTML and bypasses.
node adapters/cloudflare/verify.mjs --base-url https://staging.example --phase on \
  --path /pricing --excluded-path /app --json

# 3. After rolling back: a fresh request again returns identical origin HTML to both.
node adapters/cloudflare/verify.mjs --base-url https://staging.example --phase rollback --path /pricing
```

- `--base-url` must be an `http:` or `https:` origin only, with no credentials, path, query, or fragment. `--path` (default `/pricing`) and `--excluded-path` (default `/app`) must be exact paths without wildcards or whitespace. Invalid arguments exit `2` without echoing the rejected value.
- The script sends only harmless synthetic `GET` and `HEAD` requests with fixed browser and reader user agents. It never sends customer credentials. Its cookie and `RSC` probes use dummy values to test the bypasses.
- Reports redact the origin (`originRedacted: true`) and never print URLs, raw headers, or credentials.
- The exit code is `0` when all checks pass, `1` when a check fails, and `2` for invalid arguments.

### What `--phase on` compares

- **Readers against the expected bytes.** The script runs the real `core.optimize()` on the browser response. That confirms the page is optimizable public HTML, not an already-stripped or poisoned copy. `reader1` and `reader2` must then be byte-identical to each other and to the expected optimized bytes, with a `private` + `no-store` `Cache-Control` (in any order, with no `public` or `s-maxage`), `User-Agent` in `Vary`, and no stale validators. Target a stable public page so two fetches return the same HTML.
- **Bypasses against same-input browser probes.** `HEAD`, the query string, the cookie, `RSC: 1`, and `--excluded-path` probes are each compared with a browser request sent with the same method, query, or headers. A private excluded route such as `/account` (with `Set-Cookie`) and a `301` redirect (recorded, never followed) pass because the browser gets the same response. A `404`, a `5xx`, or an excluded page optimized for readers fails.
- **`Cache-Control` is parsed by directive.** Reordered, extended, partial, or malformed values such as `no-store, private`, `private`, or `public, ext="unclosed` on a browser, `HEAD`, query, `--phase before`, or `--phase rollback` response fail the check.
- **Visible reader cache hits fail.** Core strips the upstream `CF-Cache-Status` from transformed reader output only. A reader response that still shows `CF-Cache-Status: HIT`, `REVALIDATED`, or `STALE` therefore fails conservatively. An absent, `NONE`, or `UNKNOWN` status does not prove that no reader variant was cached. This reader check is separate from `cdnCacheProof`, which only describes the upstream original that browsers get. A browser `HIT` alone does not prove a cold start.

### Pinning the origin with `--baseline-sha256`

`--phase before` (and every phase) reports `baseline.sha256`, the SHA-256 of the browser body. Pass that value as `--baseline-sha256 <64-hex>` (either case) to `--phase rollback` or `--phase on` to fail if the origin HTML changed in any way:

```sh
node adapters/cloudflare/verify.mjs --base-url https://staging.example --phase before --json   # note baseline.sha256
node adapters/cloudflare/verify.mjs --base-url https://staging.example --phase rollback \
  --baseline-sha256 <baseline.sha256 from before>
```

Without a pinned digest, a poisoned shared cache or an already-stripped page still fails, because the browser HTML no longer shrinks under `core.optimize()`. A value that is not exactly 64 hex characters, or `--baseline-sha256` without `--base-url`, exits `2` without echoing the value.

### Edge cache versus a Worker-generated response

Cloudflare's edge cache and the response your Worker generates are separate things. [Cloudflare documents](https://developers.cloudflare.com/cache/concepts/cache-responses/) that a Worker-generated response may carry no `CF-Cache-Status` header, or `NONE`/`UNKNOWN`, while the Worker's `fetch()` subrequest to the origin has its own cache status. Repeating a request does not on its own prove that the edge cache is warm.

The `--phase on` report sets `cdnCacheProof` from the two browser responses:

- `"observed-hit"` only when the repeated browser response carries `CF-Cache-Status: HIT`.
- `"unobserved"` when both are missing, `NONE`, or `UNKNOWN`. This is normal for a Worker route and says nothing either way about the edge cache.
- `"observed-no-hit"` when Cloudflare reports a status such as `MISS` or `DYNAMIC` and the repeat is not a `HIT`.

### Sample order and requiring a cache hit (`--reader-first`, `--require-cache-hit`)

Two opt-in flags change `--phase on`. They can be used together and with `--baseline-sha256` and `--json`. Both need `--base-url` and `--phase on`. With `--phase before`, `--phase rollback`, or offline (no `--base-url`), they exit `2`.

- `--reader-first` changes the order of the four main samples. The default order is `browser1 -> reader1 -> browser2 -> reader2`. With the flag, it is `reader1 -> browser1 -> browser2 -> reader2`. The bypass probes come after the samples in the same order either way. The labels don't change, and `observations` lists the samples in the order they were actually sent.
- `--require-cache-hit` adds one check. `--phase on` fails unless `browser2` is a genuine `200 text/html` response with `CF-Cache-Status: HIT` and a public `Cache-Control`, byte-identical to `browser1`. All the other checks still run, including the reader visible-cache-hit, body-parity, baseline, and bypass checks, so any one of them still fails the run by itself.

Don't treat a `HIT` alone as proof of a cold-cache start. A `HIT` on `browser2` proves that the repeat browser request got a warm shared copy. It does not prove that the first request hit a cold cache. To test the reader-first order, use a separate path that no one has requested yet. That avoids a broad cache purge.

The sequence below records a baseline for two paths before you enable the Worker. Path A is `/pricing` and path B is `/guides/migration`. With the Worker on, it checks path A in the default browser-first order and path B in reader-first order. After rollback, it checks both paths against their own baselines. Capture the `--phase before` baselines before you turn on the exact-path Cache Rule, or before caching is enabled on path B in any other way. Otherwise the `before` requests warm path B, and it no longer starts cold when `--phase on --reader-first` runs.

```sh
BASE=https://staging.example
VERIFY=adapters/cloudflare/verify.mjs
set -e
# Print baseline.sha256 from a --json report, or exit 1 if that phase failed.
SHA='const r = JSON.parse(require("fs").readFileSync(0, "utf8")); if (!r.ok) process.exit(1); console.log(r.baseline.sha256)'

# Before enabling the Worker.
BASELINE_A=$(node "$VERIFY" --base-url "$BASE" --phase before --path /pricing --json | node -e "$SHA")
BASELINE_B=$(node "$VERIFY" --base-url "$BASE" --phase before --path /guides/migration --json | node -e "$SHA")

# With the Worker on.
node "$VERIFY" --base-url "$BASE" --phase on --path /pricing \
  --require-cache-hit --baseline-sha256 "$BASELINE_A"
node "$VERIFY" --base-url "$BASE" --phase on --path /guides/migration \
  --reader-first --require-cache-hit --baseline-sha256 "$BASELINE_B"

# After rolling back.
node "$VERIFY" --base-url "$BASE" --phase rollback --path /pricing --baseline-sha256 "$BASELINE_A"
node "$VERIFY" --base-url "$BASE" --phase rollback --path /guides/migration --baseline-sha256 "$BASELINE_B"
```

**Staging cache note.** Cloudflare does not cache HTML by default ([default cache behavior](https://developers.cloudflare.com/cache/concepts/default-cache-behavior/)). To make an otherwise dynamic HTML page cacheable for this test, point a synthetic public origin at a staging hostname and check these settings first.

- Scope any Cache Rule to the exact, deliberate public test paths, never to dynamic, session, or credential paths. Set its Browser TTL to **Respect origin** (`browser_ttl` mode `respect_origin`, [Cache Rules settings](https://developers.cloudflare.com/cache/how-to/cache-rules/settings/)) so cached originals keep their exact origin `Cache-Control`.
- Turn off automatic post-Worker HTML injection, such as Web Analytics or RUM, on just the staging hostname or test paths with a Configuration Rule (**Disable Real User Monitoring (RUM)**, `disable_rum: true`, [Configuration Rules settings](https://developers.cloudflare.com/rules/configuration-rules/settings/)). `Cache-Control: no-transform` on the source HTML cannot be used instead, because Marque bypasses `no-transform` responses.
- Keep output caching off for the Marque Worker. Don't call `caches.default.put()` and don't cache Worker responses in any other way. Then the cache status of the Worker's `fetch()` subrequest stays separate from the Worker-generated response ([Workers cache](https://developers.cloudflare.com/workers/cache/), [how Workers interact with the cache](https://developers.cloudflare.com/cache/interaction-cloudflare-products/workers/)).

### Local `workerd` versus live Cloudflare

`npx wrangler dev --local` runs the Worker on the local `workerd` runtime:

```sh
cd adapters/cloudflare
npx wrangler dev --local --ip 127.0.0.1 --port 8787 \
  --local-upstream 127.0.0.1:3000 --upstream-protocol http
node verify.mjs --base-url http://127.0.0.1:8787 --phase on
```

Local `workerd` validates bundling, runtime execution, and rollback. It does not validate Cloudflare's CDN caching, so a local run reports `cdnCacheProof: "unobserved"`. Only a staging hostname proxied by Cloudflare can show `observed-hit`.

## Rollback

Remove the routes from `wrangler.toml` and run `npx wrangler deploy`, or delete the Worker completely.

```sh
npx wrangler delete
```

Traffic returns directly to your origin immediately. With Worker output caching kept off, nothing optimized is stored in cache, so no purge is needed.

For testing, or to roll back while keeping the routes, disable optimization in configuration:

- `MARQUE_PATHS = ""` does **not** disable Marque. An empty value counts as unset, so the Worker falls back to `DEFAULT_PATHS` and keeps optimizing.
- `MARQUE_PATHS = "off"` (any value that is not an exact path), or `paths: []` in `createWorker`, disables optimization. Every request then streams through untouched.

After any rollback, confirm it with a fresh request by running `node adapters/cloudflare/verify.mjs --base-url https://staging.example --phase rollback`. To prove the origin is exactly as it was before the rollout, add `--baseline-sha256` with the `baseline.sha256` captured from `--phase before`. Any change to the origin HTML then fails the check. A poisoned shared cache that still serves compact HTML to browsers fails `--phase rollback` even without a pinned digest.

When rolling back a staged verification, leave the test Configuration Rule and exact-path Cache Rule in place while you remove the routes or disable the Worker. Run `--phase rollback --baseline-sha256` against the baselines pinned earlier, and only then clean up those test rules. No cache purge is needed.

## Tests

```sh
node --test adapters/cloudflare/cloudflare.test.mjs
```

Runs the shared Kestrel acceptance suite against real core, checks the default Worker export on `/pricing`, verifies that `wrangler.toml` routes match the enrolled paths with no wildcards, tests each bypass header, and checks that the import graph uses Web APIs only. When `bun` is installed, the suite runs under Bun as well.

```sh
node --test integration/edge-verify.test.mjs
```

Tests `verify.mjs`: the offline simulation, argument validation, and every staging phase against a real loopback HTTP server (`127.0.0.1` only, no external network), plus the `cdnCacheProof` rules.
