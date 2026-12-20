# Marque static adapter

For sites whose pages are prebuilt files served by nginx, Caddy or a Node server you control. A build step writes a compact copy of each enrolled page to `dist/_marque/`. The server hands that copy to AI retrieval readers (`ChatGPT-User`, `Claude-User`, `Perplexity-User`) and the original to everyone else. There is no runtime HTML parsing, no DNS or host move, no WAF and no new service.

## Setup

1. **Enroll pages.** Pick exact paths that are public, static, `200` and readable with JavaScript **and CSS** turned off. No prefixes, no wildcards.

2. **Add one build step** after your site build, on every deploy:

   ```sh
   node adapters/static/build.mjs --dist dist --paths /pricing,/guides/migration
   ```

   For each path it reads `dist/<path>/index.html` (or `dist/<path>.html`), runs core's `optimizeHtml`, and writes `dist/_marque/<path>/index.html` atomically. It also deletes:

   - variants for paths no longer in `--paths`,
   - the variant for any enrolled page whose source is missing, empty, not UTF-8, or that core can't optimize,
   - stray files and empty folders under `dist/_marque/`.

   It prints `N generated, N pruned, N errors` and exits `1` if any enrolled page failed. The failed page's old variant has already been deleted by then, so readers fall back to the original page, never a stale copy.

3. **Paste one server snippet.**
   - nginx: [`nginx.conf`](./nginx.conf). Put the three `map` blocks in `http {}` and list the enrolled paths in the `$marque_variant` map. In the `server {}` whose `root` is `dist`, put the `set`/`if` lines at server level (above your own server-level rewrites) and add the three `location` blocks (the `~*` one above your own regex locations). Do not add a `location` per enrolled path: requests that are not served a variant never touch Marque, so your own locations keep serving them with your own headers. The `/_marque/` location's `add_header` lines replace server-level `add_header` for the variant, so repeat headers such as HSTS there if you use them.
   - Caddy: [`Caddyfile`](./Caddyfile). Copy `@marque` and the `route` block into your site, before `file_server`, and list the enrolled paths in the `expression` line.

   Both snippets serve the variant only for `GET`, an exact enrolled path, an empty query string and a reader user-agent token. They skip it when the request has `Cookie`, `Authorization`, `Proxy-Authorization`, `Range`, `If-Range`, a conditional header (`If-Match`, `If-None-Match`, `If-Modified-Since`, `If-Unmodified-Since`: the variant has no validators, so only the original can answer them), `Poppy-Session`, preview, draft or protection-bypass headers, Cloudflare Access headers, framework/RSC headers (`RSC`, `Next-Router-State-Tree`, `Next-Router-Prefetch`, `Next-Router-Segment-Prefetch`, `Next-Action`, `X-Nextjs-Data`, `X-Middleware-Subrequest`), or any `Cache-Control`. The variant is `internal` (a direct `/_marque/...` request gets a 404, including `/_MARQUE/...`, `//_marque/...` and `/x/../_marque/...`), and is sent with `Cache-Control: private, no-store`, `Vary: User-Agent` and no `ETag`, `Last-Modified` or `Accept-Ranges`. Site-wide shared-cache headers are kept off it too: the Caddyfile deletes `CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control`, `Vercel-CDN-Cache-Control`, `Surrogate-Control`, `Edge-Control`, `Expires` and `Pragma`; nginx gets the same effect because the `/_marque/` location's `add_header` replaces server-level ones, and it sets `expires off`. **If the variant file is missing, the original page is served**; nginx also falls back if the file disappears between its existence check and the open (as a rebuild can do mid-request).

Node servers can use `selectVariant(request, paths)` from `index.mjs`, which is the executable spec for both snippets, or `createDirHandler({ distDir, paths })`.

## Verify

```sh
curl -s -o /dev/null -D - "https://example.com/pricing"                       # original: your normal Cache-Control, ETag
curl -s -o /dev/null -D - -A "Claude-User/1.0" "https://example.com/pricing"  # variant: Cache-Control: private, no-store; Vary: User-Agent
curl -s -A "Claude-User/1.0" "https://example.com/pricing" | grep -c '<style'    # 0
curl -s -A "Claude-User/1.0" -H 'Cookie: a=b' "https://example.com/pricing" | grep -c '<style'  # original again
curl -s -o /dev/null -D - -A "Claude-User/1.0" "https://example.com/_marque/pricing/index.html"  # 404
```

Don't use `curl -I` (or `-sI`, `--head`) to check the variant: it sends `HEAD`, and Marque serves only `GET`, so `-I` always shows the original page's headers. `-o /dev/null -D -` sends a `GET` and prints only the headers.

If a CDN sits in front of the server, repeat the browser and `Claude-User` requests in alternation and check that browsers keep getting the original. CDN rules that ignore origin `Cache-Control` (such as "cache everything" with an edge TTL override) must exclude enrolled paths.

## Rollback (one step)

Remove the snippet and reload the server, then delete `dist/_marque` (`rm -rf dist/_marque`) and drop the build step. Either half alone is also safe. Without the snippet, nothing serves `_marque`. Without the folder, the snippets fall back to the original pages.

## Limits

- Build time can't see runtime status, `Set-Cookie` or cache headers. Enroll only pages that are static, public and `200`.
- A variant is only as fresh as the last build. Rebuilding prunes stale variants automatically.
- The user-agent is a format hint, not access control. Anyone can send `Claude-User`, so only enroll public pages.
- Hosts without header-conditional rewrites (GitHub Pages, S3 website hosting, Netlify `_redirects`) can't use this adapter.

## API (`index.mjs`)

| Export | Purpose |
| --- | --- |
| `buildVariants({ read, write, remove, listExisting, paths })` | Storage-agnostic build: generate, validate, prune. |
| `generateStaticDir({ distDir, outDir = "_marque", paths })` | Filesystem build used by `build.mjs`. |
| `selectVariant(request, paths)` | `"/_marque/<path>/index.html"` or `null`. |
| `createHandleRequest({ paths, upstream })` | Async. Builds variants in memory from `upstream`, then serves them. This is the acceptance-test hook. |
| `createDirHandler({ distDir, paths })` | Serves a `dist` folder with the same fallback as the snippets. |

Tests: `node --test adapters/static/static.test.mjs`.
