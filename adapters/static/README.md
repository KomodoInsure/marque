# Marque static adapter

Use this adapter for prebuilt static pages served by nginx, Caddy, or a Node server you control. A build step writes a compact copy of each enrolled page to `dist/_marque/`, and the server sends that copy to user-initiated AI retrieval readers (`ChatGPT-User`, `Claude-User`, `Perplexity-User`) while sending the original file to everyone else. There is no runtime HTML parsing, no DNS or host move, no WAF, and no new service.

## Setup

1. **Choose exact paths to enroll.** Pick static public pages that return HTTP `200` and stay accurate with JavaScript and CSS disabled. Wildcards and prefixes are unsupported. Run the raw-response check in [`core/README.md`](../../core/README.md#checking-a-page-before-enrolling) before enrolling a page.

2. **Add one build step** after your site build on every deploy.

   ```sh
   node adapters/static/build.mjs --dist dist --paths /pricing,/guides/migration
   ```

   For each enrolled path, the script reads `dist/<path>/index.html` (or `dist/<path>.html`), runs `optimizeHtml` from core, and writes `dist/_marque/<path>/index.html` atomically. It also removes three kinds of stale files.

   - Variants for paths removed from `--paths`
   - The variant for any enrolled page whose source is missing, empty, invalid UTF-8, or declined by core
   - Stray files and empty folders under `dist/_marque/`

   The script prints `marque: N generated, N pruned, N errors` and exits `1` when any enrolled page fails. Because any previous variant for a failed page is deleted before exit, readers fall back to the original page and never receive a stale copy. Pass `--out <folder>` to change `_marque`.

3. **Add one server snippet.**

   For **nginx**, copy [`nginx.conf`](./nginx.conf). Place the three `map` blocks inside `http {}` and list your enrolled paths in `$marque_variant`. Inside the `server {}` whose `root` points at `dist`, put the `set`/`if` lines at server level (above your own server-level rewrites) and include the three `location` blocks (keeping the `~*` block above your own regex locations). Avoid adding per-path `location` blocks, so every request that skips Marque stays in your existing locations with your existing headers. Inside `location ^~ /_marque/`, `add_header` replaces server-level `add_header` directives for variants, so repeat headers such as HSTS there if your site sends them.

   For **Caddy**, copy `@marque` and the `route` block from [`Caddyfile`](./Caddyfile) into your site block before `file_server`, and list your enrolled paths in the `expression` line. To enroll the homepage, include `/` in `--paths` and add `{http.request.orig_uri.path} == "/"` to the `@marque` expression (Caddy normalizes `/_marque//index.html` to `/_marque/index.html` in both `file` and `rewrite`).

   Both snippets serve the variant only for `GET`, an exact enrolled path, an empty query string, and a reader `User-Agent` token. They fall back to the original page when the request carries `Cookie`, `Authorization`, `Proxy-Authorization`, `Range`, `If-Range`, a conditional validator header (`If-Match`, `If-None-Match`, `If-Modified-Since`, `If-Unmodified-Since`, because variants carry no validators), `Poppy-Session`, preview, draft, or protection-bypass headers, Cloudflare Access headers, Next.js or RSC framework headers (`RSC`, `Next-Router-State-Tree`, `Next-Router-Prefetch`, `Next-Router-Segment-Prefetch`, `Next-Action`, `X-Nextjs-Data`, `X-Middleware-Subrequest`), or any request `Cache-Control`.

   Direct requests to `/_marque/...` return `404` (including `/_MARQUE/...`, `//_marque/...`, and `/x/../_marque/...`). Variants are served with `Cache-Control: private, no-store`, `Vary: User-Agent`, `X-Robots-Tag: noindex`, `X-Content-Type-Options: nosniff`, and no `ETag`, `Last-Modified`, or `Accept-Ranges`. Inherited shared-cache headers are kept off variants too (`Caddyfile` strips `CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control`, `Vercel-CDN-Cache-Control`, `Surrogate-Control`, `Edge-Control`, `Expires`, and `Pragma`, while `nginx.conf` sets `expires off` and replaces server-level `add_header`). When a variant file is missing or deleted mid-request during a rebuild, both servers fall back to the original page.

Node servers can call `selectVariant(request, paths)` (the executable spec for both snippets) or `createDirHandler({ distDir, paths })` from `index.mjs`.

## Verify

```sh
curl -s -o /dev/null -D - "https://example.com/pricing"                       # original headers (normal Cache-Control, ETag)
curl -s -o /dev/null -D - -A "Claude-User/1.0" "https://example.com/pricing"  # variant (Cache-Control: private, no-store, Vary: User-Agent)
curl -s -A "Claude-User/1.0" "https://example.com/pricing" | grep -c '<style'    # 0
curl -s -A "Claude-User/1.0" -H 'Cookie: a=b' "https://example.com/pricing" | grep -c '<style'  # original again
curl -s -o /dev/null -D - -A "Claude-User/1.0" "https://example.com/_marque/pricing/index.html"  # 404
```

Avoid `curl -I` (`-sI` or `--head`) when checking variants because `HEAD` bypasses Marque and shows the original page's headers. `-o /dev/null -D -` sends a `GET` and prints only the response headers.

If a CDN sits in front of your server, repeat browser and `Claude-User/1.0` `GET` requests in alternation and verify that browsers keep receiving the original page. Exclude enrolled paths from any CDN rule that overrides origin `Cache-Control` (such as a forced edge TTL).

## Rollback

Remove the server snippet and reload nginx or Caddy, then delete `dist/_marque` (`rm -rf dist/_marque`) and drop the build step. Either step works independently. Without the snippet nothing serves `_marque`, and without `dist/_marque` both snippets fall back to the original files.

## Limits

- Build time has no access to runtime status codes, `Set-Cookie`, or HTTP cache headers. Enroll only static public `200` pages.
- Variants reflect the last build, and every rebuild prunes stale outputs automatically.
- A `User-Agent` header is an unverified format hint that any client can send, so enroll public pages only. See [`core/README.md`](../../core/README.md#user-agents) for provider token links and traffic rules.
- Static hosts without header-conditional rewrites (GitHub Pages, S3 website hosting, Netlify `_redirects`) cannot run this adapter.

## API (`index.mjs`)

| Export | Purpose |
| --- | --- |
| `buildVariants({ read, write, remove, listExisting, paths })` | Storage-agnostic build that generates, validates, and prunes variants |
| `generateStaticDir({ distDir, outDir = "_marque", paths })` | Filesystem build used by `build.mjs` |
| `selectVariant(request, paths)` | Returns `"/_marque/<path>/index.html"` (or `"/_marque/index.html"` for `"/"`) or `null` |
| `createHandleRequest({ paths, upstream })` | Async acceptance-test hook that builds variants from `upstream` in memory and serves them |
| `createDirHandler({ distDir, paths })` | Serves a `dist` folder with the same fallback behavior as the nginx and Caddy snippets |

Run adapter tests with `node --test adapters/static/static.test.mjs`.
