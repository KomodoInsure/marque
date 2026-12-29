# Marque static adapter

Use this adapter for prebuilt static pages served by nginx, Caddy, or a Node server you control. A build step writes a compact copy of each enrolled page to `dist/_marque/`, and the server sends that copy to user-initiated AI retrieval readers (`ChatGPT-User`, `Claude-User`, `Perplexity-User`) while sending the original file to everyone else. There is no runtime HTML parsing (except in a Node handler that [counts actions](#count-the-actions-that-readers-see)), no DNS or host move, no WAF, and no new service.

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

   `build.mjs` and `index.mjs` import `core/` and `analytics/`. If you copy them out of a checkout, copy `core/`, `analytics/`, and `adapters/static/` together and keep their relative layout. The optional `access-log.mjs` also needs `cli/`.

3. **Add one server snippet.**

   For **nginx**, copy [`nginx.conf`](./nginx.conf). Place the four `map` blocks inside `http {}` and list your enrolled paths in `$marque_variant`. Write each one as `"~^1:/pricing\z"`, because plain nginx `map` keys ignore case and would also match `/PRICING`. Escape regex characters, such as the dot in `/v1\.0`. Inside the `server {}` whose `root` points at `dist`, put the `set`/`if` lines at server level (above your own server-level rewrites) and include the three `location` blocks (keeping the `~*` block above your own regex locations). Avoid adding per-path `location` blocks, so every request that skips Marque stays in your existing locations with your existing headers. Inside `location ^~ /_marque/`, `add_header` replaces server-level `add_header` directives for variants, so repeat headers such as HSTS there if your site sends them.

   For **Caddy**, copy `@marque` and the `route` block from [`Caddyfile`](./Caddyfile) into your site block before `file_server`, and list your enrolled paths in the `expression` line. To enroll the homepage, include `/` in `--paths` and add `{http.request.orig_uri.path} == "/"` to the `@marque` expression (Caddy normalizes `/_marque//index.html` to `/_marque/index.html` in both `file` and `rewrite`).

   Both snippets serve the variant only for `GET`, an exact enrolled path, an empty query string, and a reader `User-Agent` token. They fall back to the original page when the request carries `Cookie`, `Authorization`, `Proxy-Authorization`, `Range`, `If-Range`, a conditional validator header (`If-Match`, `If-None-Match`, `If-Modified-Since`, `If-Unmodified-Since`, because variants carry no validators), `Poppy-Session`, preview, draft, or protection-bypass headers, Cloudflare Access headers, Next.js or RSC framework headers (`RSC`, `Next-Router-State-Tree`, `Next-Router-Prefetch`, `Next-Router-Segment-Prefetch`, `Next-Action`, `X-Nextjs-Data`, `X-Middleware-Subrequest`), or any request `Cache-Control`.

   They also keep the original page for a request that names a reader but looks like something else, by the same rules as `core/`:

   - It has a `Signature`, `Signature-Input` or `Signature-Agent` header, which signed browser agents send.
   - It looks like a browser loading a page: it has `Sec-Fetch-User`, `Upgrade-Insecure-Requests`, `Sec-Purpose` or `Purpose`, or a `Sec-Fetch-Mode`, `Sec-Fetch-Dest` or `Sec-Fetch-Site` value that a programmatic `fetch()` does not send. `cors`, `empty` and `cross-site`, for example, are fine.
   - Its `User-Agent` also names another agent that `core/agents.mjs` knows, such as `ChatGPT-User/1.0 Claude-Agent/1.0`.

   nginx cannot tell an empty header from a missing one, so it ignores empty headers.

   Direct requests to `/_marque/...` return `404` (including `/_MARQUE/...`, `//_marque/...`, and `/x/../_marque/...`). Variants are served with `Cache-Control: private, no-store`, `Vary: User-Agent`, `X-Robots-Tag: noindex`, `X-Content-Type-Options: nosniff`, and no `ETag`, `Last-Modified`, or `Accept-Ranges`. Inherited shared-cache headers are kept off variants too (`Caddyfile` strips `CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control`, `Vercel-CDN-Cache-Control`, `Surrogate-Control`, `Edge-Control`, `Expires`, and `Pragma`, while `nginx.conf` sets `expires off` and replaces server-level `add_header`). When a variant file is missing or deleted mid-request during a rebuild, both servers fall back to the original page.

Node servers can call `selectVariant(request, paths)` (the executable spec for both snippets) or `createDirHandler({ distDir, paths })` from `index.mjs`.

## Opt-in Markdown

A reader can ask for Markdown with an `Accept` header, such as `Accept: text/markdown`. This is off by default and works only with the Node handlers in `index.mjs`.

1. Build with `--markdown`. Add `--site-origin` with your site's public origin so the Markdown can name its source and use absolute links.

   ```sh
   node adapters/static/build.mjs --dist dist --paths /pricing,/guides/migration --markdown --site-origin https://example.com
   ```

   Each page that converts gets `dist/_marque/<path>/index.md` beside its `index.html`. A page with compact HTML that does not convert, or whose Markdown is not smaller than both the original and the compact HTML, keeps its compact HTML. The script names it on stderr (`marque: no markdown /pricing: ...`), and the exit code does not change. Building again without `--markdown` deletes every `index.md` and `index.md.json`.

   An already-clean public page, with nothing to strip, normally fails the build. With `--markdown` it gets `index.md` alone when its Markdown is smaller, with no redundant `index.html`, and readers that do not ask for Markdown get the original. The script prints `marque: markdown  /pricing` for it and does not count it as generated. If there is no smaller Markdown either, the page is still an error and the script exits `1`.

   Markdown has no `<head>`, so when a page restricts robots (such as `noarchive`, `noai`, or `max-snippet:0`) or names one canonical URL, the build also writes `index.md.json`. The Node handlers send what it holds as `X-Robots-Tag`, always with `noindex`, and `Link: <...>; rel="canonical"`. A page that names several different canonical URLs gets no `Link`. If you copy the files elsewhere, keep each `index.md.json` beside its `index.md`.

   `--site-origin` takes an exact `http` or `https` origin. A path, query, fragment, credentials, spaces, or an `.invalid` host is refused. Without the flag, links stay as they are in the page and no source line is added.

2. Turn it on in the handler.

   ```js
   const handle = createDirHandler({ distDir: "dist", paths: ["/pricing"], markdown: true });
   ```

   To also serve Markdown directly to the three named readers (`ChatGPT-User`, `Claude-User`, `Perplexity-User`) even when they send `Accept: text/html...`, `Accept: */*`, or no `Accept` header (unless their `Accept` explicitly refuses Markdown with `text/markdown;q=0` or is malformed), pass `markdownForReaders: true` alongside `markdown: true`. It is off by default and never changes browsers, crawlers, or unnamed `markdownByAccept` clients.

Unless you turn on [`markdownByAccept`](#clients-without-a-known-name), only a request that already qualifies for the compact page can get Markdown, and `core/` alone decides whether its `Accept` header prefers it. If the `.md` file is missing or unreadable, or its `index.md.json` is there but invalid, the reader gets the compact HTML, and if that is missing too, the original page. With `markdown: true`, both compact formats send `Vary: Accept-Encoding, User-Agent, Accept`. Direct requests to `/_marque/.../index.md` and `index.md.json` return `404`.

**`nginx.conf` and `Caddyfile` serve compact HTML only.** They ignore `Accept` on purpose. Choosing a format correctly means parsing quality values, wildcards and quoted parameters (RFC 9110), which their maps and matchers cannot do reliably. With those snippets a reader that asks for Markdown still gets compact HTML, any `index.md` files stay unused, and `/_marque/` stays blocked. Skip `--markdown` there, or send enrolled paths to a Node server that uses `createDirHandler`.

### Clients without a known name

`markdown: true` alone answers only the three named readers. Add `markdownByAccept: true` to also serve Markdown to a client Marque has no name for, when its `Accept` header prefers it.

```js
const handle = createDirHandler({ distDir: "dist", paths: ["/pricing"], markdown: true, markdownByAccept: true });
```

It is off by default and does nothing without `markdown: true`.

| Client | Prefers Markdown | Gets |
| --- | --- | --- |
| One of the three named readers | Yes | Markdown, else compact HTML, else the original |
| One of the three named readers | No | Compact HTML, else the original |
| A client without a known name | Yes | Markdown, else the original, never compact HTML |
| A client without a known name | No | The original |
| Interactive browser agents, such as `Claude-Agent`, page navigations and crawlers | Either | The original |

An unnamed client asked for Markdown and nothing else, so a page whose `index.md` is missing or unreadable, or whose `index.md.json` is invalid, falls straight back to the original. `core/` decides who counts as which client. Every other rule, such as exact paths and bypass headers, still applies.

## Opt-in actions

An action is a read-only `GET` form you declare for one exact page, such as a stock check. Marque adds it to the compact HTML and the Markdown that readers get. Browsers keep getting your page as it is, without the form. This is off by default.

1. List the actions in a JSON file. The top level is an array.

   ```json
   [
     {
       "path": "/products",
       "title": "Check availability",
       "endpoint": "/api/availability",
       "fields": [
         {
           "name": "sku",
           "label": "Product",
           "type": "select",
           "required": true,
           "options": [
             { "value": "desk", "label": "Desk" },
             { "value": "chair", "label": "Chair" }
           ]
         },
         {
           "name": "store",
           "label": "Store",
           "type": "select",
           "required": true,
           "options": [
             { "value": "north", "label": "North" },
             { "value": "south", "label": "South" }
           ]
         }
       ]
     }
   ]
   ```

   You own the endpoint, so you choose the fields it takes. `core/` supports the types `select`, `number` and `checkbox`.

   - `path` must be one of `--paths`, spelled the same way.
   - `endpoint` is a path on the same site. It cannot be an enrolled page or in the `_marque` (or `--out`) folder.

2. Build with `--actions` and your site's public origin. Actions need `--site-origin` even without `--markdown`. It must be `https:`, or `http:` on `localhost`, `*.localhost`, `127.0.0.1` or `[::1]`.

   ```sh
   node adapters/static/build.mjs --dist dist --paths /products,/pricing --site-origin https://example.com --actions actions.json
   ```

   In JavaScript, pass the same array as `actions` to `generateStaticDir`, `buildVariants` or `createHandleRequest`. `createDirHandler` and `selectVariant` have no such option, because they serve what the build wrote.

3. Serve the endpoint yourself. A submitted form is a request such as `/api/availability?sku=desk&store=north`, which is not an enrolled page, so Marque never handles it. `createDirHandler` answers `404` for a path that is not in `dist`, so route the endpoint before it. The build does not check that the endpoint works.

**If a page cannot have its action:**

| What happened | Result |
| --- | --- |
| Compact HTML cannot have it, or would not be smaller than the original with it. A page with little to remove often fails this way, and so does one whose own form for the same endpoint has other fields or might be hidden by the page's CSS, such as in a media query. | The page is an error and the script exits `1`. Both of its variants are deleted, so readers get the original. They never get a compact page without the action. |
| Only the Markdown cannot have it, or is not smaller than the compact HTML with it | The compact HTML with the action stays, any earlier `index.md` is deleted, and the script names the page on stderr (`marque: no markdown ...`). The exit code does not change. A client that is served through `markdownByAccept` gets the original. |
| The JSON file cannot be read or is not valid, or `--site-origin` is missing or not allowed | The script exits `1` before it changes anything in `dist`, so the last build stays. |
| `--actions` has no value, or an empty one | The script exits `2`, like any wrong command line, and changes nothing. |

**To remove actions, build again** without `--actions`, or with `[]` in the file. Until then, the files from the last build keep the form. When you remove a page from `--paths`, also remove its actions from the file, or the build is refused.

`--site-origin` also changes the Markdown of your other pages, which then names its source and has absolute links. Nothing else about pages without an action changes.

**Your own `htmlToMarkdown`** also gets `path` and `actions` for a page with actions. Pass its options on to core's `htmlToMarkdown`, or write the `## Actions` section the same way. The build reads the result back, and skips the Markdown if an action is missing or its endpoint, fields or values changed.

**nginx and Caddy serve actions in compact HTML only.** They ignore `Accept`, as [above](#opt-in-markdown), and need no change for this. They cannot [count them](#count-the-actions-that-readers-see). Send the endpoint to your backend with a `location` or `handle` of its own, as for any other route.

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

## Opt-in response analytics

Analytics answers one question: when an assistant fetched an enrolled page for a person, did it get the compact copy? It is off by default, and `nginx.conf` and `Caddyfile` do not log anything. Turning it on does not change a response. Each counted request becomes one `marque.response.v1` event.

| Result | Reason | Meaning |
| --- | --- | --- |
| `compact` | `prebuilt` | The reader got the variant. |
| `original` | `variant_unavailable` | The request qualified, but the variant file was missing, so the original was served. Run `build.mjs`. A clean page that has only `index.md` also gives this for readers that take HTML, and needs no rebuild. |
| `original` | `request_bypass` | A query string, cookie, or other bypass header kept the original. The Node handler gives finer reasons, such as `query_string`. |
| `error` | `upstream_4xx`, `upstream_5xx` | The response was `4xx` or `5xx`. |

Only `GET`s from the three readers on enrolled paths are counted, unless a Node handler has [`observeAgents`](#observe-more-agents) on. Browsers, crawlers, `HEAD`, other paths, and internal subrequests are not. Events never hold a URL, query string, IP address, header, or raw user agent. Byte counts are always `null` here, because a server log only knows bytes on the wire, not HTML size.

### Node

Pass `analytics` to `createDirHandler`, either a function that receives each event or an options object. No normalizer is needed.

```js
const handle = createDirHandler({ distDir: "dist", paths: ["/pricing"], analytics: { jsonLog: true } });
```

`jsonLog: true` prints one JSON line per event with `console.log`. If your server prints other lines to stdout too, use `analytics: (event) => ...` to send events elsewhere.

Add `metrics: true` next to `analytics` to give each event a `metrics` object. For a compact page it holds the `format` served (`html` or `markdown`) and `processingUs`, the time Marque spent finding and reading the variant and building the response. That is wall time in whole microseconds, without network time. `region` and the compression fields are always `null`, because this adapter knows neither, and it never guesses them from request headers. Every metric is `null` for an original page. With `markdown: true` and no `metrics`, compact events carry only the `format`. With [`observeAgents`](#observe-more-agents) on, the event has `format` itself, and `metrics` only when you turn them on.

nginx and Caddy log lines have no `metrics`, and `access-log.mjs` drops a line that does.

#### Observe more agents

Add `observeAgents: true` next to `analytics` to also count agents beyond the three named readers. It is off by default, never changes a response and is independent of `markdownByAccept`: with `markdownByAccept` alone, unnamed clients get Markdown and are not counted.

```js
const handle = createDirHandler({ distDir: "dist", paths: ["/pricing"], analytics: { jsonLog: true }, observeAgents: true });
```

A visit from a named reader is still a `marque.response.v1` event, now with an `agent` object and the `format` served. Any other known agent, and any client that prefers Markdown, gives one `marque.agent_observation.v1` event instead, so reader counts stay the same. An ordinary browser gives none. With `markdownByAccept` on, an original page has core's reason, such as `interactive_agent` or `crawler_not_eligible`. Without it the reason is `not_optimized`.

A Node server cannot verify who sent a request, so an agent is only what it claims to be, or unknown. Marque does not treat headers such as `X-Verified-Bot` as proof, because any client can send them.

If a CDN or firewall you control verifies bots before requests reach Node, pass its answer in with `getAgentEvidence`:

```js
const getAgentEvidence = (request) => {
  const family = verifiedByMyEdge(request); // your code: a known family, such as "ChatGPT-Agent", or null
  return family ? { host: { verified: true, family } } : null;
};
```

- `core/` also takes the other evidence described for `classifyAgent()`, such as `clientIp` with `ipRanges`. Any other key is ignored.
- Return a result only when the request provably came through that edge. If the edge passes it in a header, it must remove any copy the client sent, and Node must not be reachable directly.
- It must be synchronous. If it throws or returns a promise, there is no evidence: unnamed clients get the original page, and named readers are served as they are without a hook.
- It is asked at most once per request. As an option of the handler it informs both events and which page is served, with or without `markdownByAccept`. Evidence only ever keeps the original page, such as for a verified `GPTBot` that calls itself `Claude-User`. A `verifySignature` callback in it also runs at most once per request. Inside `analytics` it informs events only.

#### Count the actions that readers see

With [actions](#opt-in-actions) in the build, `actionIds` gives an action an alias for analytics, by its endpoint path. It is off by default and needs `analytics`:

```js
const handle = createDirHandler({
  distDir: "dist", paths: ["/products", "/pricing"], analytics: { jsonLog: true },
  actionIds: { "/api/availability": "check_stock" },
});
```

`createHandleRequest` takes the same option. Each page served with that action then adds one `marque.action.v1` event, after the unchanged `marque.response.v1`:

```json
{"schema":"marque.action.v1","ts":"2026-12-21T17:51:16Z","environment":"production","adapter":"static","page":"/products","action":"check_stock","stage":"exposure","reader":"Claude-User","format":"html","outcome":null}
```

- **Only the Node handlers count actions.** nginx and Caddy serve the same pages with their actions, but a log line does not say which actions a page had. `access-log.mjs` makes `marque.response.v1` events only. It emits no action event, and drops a log line that is one.
- **It counts pages served, not calls.** `stage` is always `exposure` here. Your site runs the endpoint, so it counts calls, results, and conversions itself, for example with the [same schema](../../analytics/README.md#action-events). Nothing joins these counts to one another or to a person.
- **Only what was served counts.** A page whose own form already uses the endpoint, an original page, `HEAD` and an error add nothing.
- **`createDirHandler` reads the actions from the built files,** in the section Marque adds them in. If your original page already has a `data-marque-actions` attribute anywhere, Marque cannot tell the two apart and counts nothing for that page. The original file must be in `dist` too. It reads the original, and parses that one section, once for each version of a page it serves, after it has measured `processingUs`. If a file cannot be read, that request counts nothing and the next one tries again.
- **Only aliases leave the server.** An event never holds an endpoint, URL, parameter, header, or personal data. An action without an alias is not counted, and its endpoint is never used instead.
- **An alias** is up to 64 lowercase letters, digits, `_`, and `-`, starting with a letter. Invalid entries are ignored one by one, and never affect a page.
- **`reader` is `null`** for a client that got Markdown through `markdownByAccept`. It is counted even without `observeAgents`.
- `actionIds` replaces `analytics.actionIds`, also when it is empty.

### nginx

1. Keep `nginx.conf` as installed and add [`nginx-analytics.conf`](./nginx-analytics.conf): its `http {}` part below the Marque maps, and its two `server {}` lines **above** `set $marque_from "";`.
2. List the same enrolled paths in `$marque_page`, in the same case-sensitive `"~^...\z"` form, and set the log path. The value on the right is the page ID to log. It can be the path or an alias such as `pricing`. Aliases and paths with a colon, such as `/wiki/Help:Pricing`, work without editing `$marque_log`.
3. Check your own `access_log`. nginx does not combine levels, so an `access_log` in `http {}` stops working for this server once Marque adds one in `server {}`. Repeat yours next to it. A `location` with its own `access_log` needs Marque's line repeated there.

### Caddy

Use [`Caddyfile.analytics`](./Caddyfile.analytics) in place of `@marque` and `route` from `Caddyfile`.

1. **Merge the global block.** It must be the first block in your Caddyfile, and Caddy allows only one. If you already have one, add `exclude http.log.access` to its `log` or `log default` block. If it has neither, copy in `log default { ... }`, keeping the line breaks.
2. **Copy the site parts:** the matcher snippet, the `log marque` block, the site-level logging lines, and `route`. The serving rules are the same as in `Caddyfile`. Keep the logging lines outside `route`, so they also cover redirects and login prompts.
3. **List your enrolled paths** in both the `expression` line and the `{marque_page}` map.

By default the only access log this creates is `marque.jsonl`. Caddy would otherwise print every request on the same port, including requests to sibling sites and unknown hosts, to its default log with IP address and URL. The global `exclude` and the site's `log_skip` prevent that.

**Both can silence access logs you already have.** Check these before you reload:

- **Any site on the server.** The global `exclude` stops access logs that go to Caddy's default log, such as a bare `log` line. Give each one you want to keep a name and its own output, such as `log sibling { output file /var/log/caddy/sibling.log }`. Logs like that are not affected.
- **The Marque site.** `log_skip` turns off its existing access log too. Name that log the same way, such as `log site { ... }`, and replace the `log_name`, `@marque_unlogged`, and `log_skip` lines with this one:

  ```caddyfile
  log_name @marque_log site marque
  ```

  Your log then gets every request as before, and reader requests in it gain the Marque fields. If you leave its name out of `log_name`, it loses the reader requests.

It uses stock Caddy only, which has real limits:

- **The log filter removes named fields and cannot keep only named ones.** If your site has its own `log_append`, that field is also written to `marque.jsonl`. The normalizer drops those lines, but the value is already on disk. Add `<field> delete` to the filter for each one.
- Caddy's error logs are separate and stay on. A handler error, such as an unreachable proxy, is still printed with the request's URL and IP address, once per logger in `log_name`.
- Lines may be slightly out of order.
- Caddy cannot label a `4xx` or `5xx` as an error. It logs `status`, and the normalizer converts it.

### Read the log

Run these from a Marque checkout. nginx and Caddy lines both need `access-log.mjs`, which converts timestamps to UTC, turns Caddy's `status` into errors, and drops any line that has an unknown field or is not valid. It prints how many it dropped, never what they said. [`marque report`](../../cli/README.md#marque-report) then summarizes the events.

```sh
node adapters/static/access-log.mjs /var/log/nginx/marque.jsonl | node cli/check.mjs report
node adapters/static/access-log.mjs /var/log/caddy/marque.jsonl | node cli/check.mjs report --json
```

On a staging server, set the environment to `test` in the config so its traffic stays out of production numbers.

### Coverage

Only requests that reach this server are counted. If a CDN in front answers from its cache, that visit is missing from the log, so counts are a lower bound. With nginx, a request answered by a server-level `return` above Marque's lines is missing too. A user agent can be faked, so treat counts as an estimate.

## What needs Node

`markdownByAccept`, `observeAgents` and `getAgentEvidence` work only with the Node handlers in `index.mjs`. `nginx.conf`, `nginx-analytics.conf`, `Caddyfile`, `Caddyfile.analytics` and `access-log.mjs` handle the three named readers and nothing else.

- **`markdownByAccept`** needs strict RFC 9110 parsing of `Accept`, a way to tell interactive browsers and crawlers from other clients, and a fallback that skips compact HTML. A regular expression on `Accept` gets quality values, wildcards and quoted parameters wrong.
- **`observeAgents`** records whether a client prefers Markdown, which needs the same parsing, and whether it is verified. Stock nginx and Caddy have no bot verification, and a header that says a client is verified proves nothing.

`access-log.mjs` drops log lines that name any other agent.

[Counting actions](#count-the-actions-that-readers-see) with `actionIds` needs a Node handler too. The server snippets and `access-log.mjs` never emit `marque.action.v1`.

The snippets do refuse a named reader whose own headers contradict it, as described in [Setup](#setup). They only check that signature headers are present, and never verify one.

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
| `buildVariants({ read, write, remove, listExisting, paths })` | Storage-agnostic build that generates, validates, and prunes variants. For Markdown, add `markdown`, `siteOrigin`, `htmlToMarkdown`, `writeMarkdown`, `removeMarkdown`, and `listExistingMarkdown`, plus `writeMarkdownHeaders`, `removeMarkdownHeaders`, and `listExistingMarkdownHeaders` for the headers in the returned `markdownHeaders` map. `actions` adds [actions](#opt-in-actions) |
| `generateStaticDir({ distDir, outDir = "_marque", paths, markdown, siteOrigin, actions })` | Filesystem build used by `build.mjs` |
| `selectVariant(request, paths, { markdown, markdownForReaders, markdownByAccept, getAgentEvidence })` | Returns `"/_marque/<path>/index.html"` (or `"/_marque/index.html"` for `"/"`) or `null`. With `markdown: true` it returns the `index.md` path when the request prefers Markdown (or for a named reader with `markdownForReaders: true` unless `Accept` refuses Markdown or is malformed), whether or not that file exists. If it does not, serve the compact HTML to a named reader (`isReader`) and the original to anyone else |
| `variantPath(path)`, `markdownVariantPath(path)` | The two file paths for an enrolled path |
| `variantResponse(body, method, { format, markdown, headers })` | The response for a variant. For Markdown, pass the page's entry from `markdownHeaders` as `headers` |
| `createHandleRequest({ paths, upstream, origin, siteOrigin, actions, actionIds, analytics, markdown, markdownForReaders, markdownByAccept, metrics, observeAgents, getAgentEvidence })` | Async acceptance-test hook that builds variants from `upstream` in memory and serves them. `origin` is only where pages are fetched from, and it never appears in Markdown or an action |
| `isSiteOrigin(value)` | Whether `value` is an exact public origin that `siteOrigin` accepts |
| `createDirHandler({ distDir, paths, actionIds, analytics, markdown, markdownForReaders, markdownByAccept, metrics, observeAgents, getAgentEvidence })` | Serves a `dist` folder with the same fallback behavior as the nginx and Caddy snippets, plus opt-in Markdown |

`markdown`, `markdownForReaders`, `markdownByAccept`, `metrics` and `observeAgents` default to `false`, and only `true` turns them on. `actions` is off when it is `undefined` or `[]`, and any other value that is not a valid list throws a `TypeError` before anything is read or written. `actionIds` does nothing without `analytics`, and never throws. `siteOrigin` is the public origin used in Markdown, as for `--site-origin`, and an invalid one throws a `TypeError`. The handlers and builders use core's `prefersMarkdown` and `htmlToMarkdown` unless you pass your own under the same names.

Run adapter tests with `node --test adapters/static/*.test.mjs`.
