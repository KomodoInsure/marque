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

   Optionally set `MARQUE_READER_NO_TRANSFORM = "true"` in the same `[vars]` block to send generated reader copies, HTML or Markdown, with `Cache-Control: private, no-store, no-transform`. It is off by default and only the exact string `"true"` turns it on. Browser responses and every pass-through response are never changed. See the RUM caveat below before enabling it.

   Optionally set `MARQUE_MARKDOWN = "true"` to answer readers whose `Accept` prefers Markdown with `Content-Type: text/markdown; charset=utf-8`. It is off by default. Readers that do not ask for Markdown, and pages core cannot safely convert, still get compact HTML. Generated copies in either format carry `Cache-Control: private, no-store` and `Vary: User-Agent, Accept`.

   Optionally add `MARQUE_MARKDOWN_FOR_READERS = "true"` (in code: `markdownForReaders: true`) to serve Markdown directly to the three named readers (`ChatGPT-User`, `Claude-User`, `Perplexity-User`) even when they send `Accept: text/html...`, `Accept: */*`, or no `Accept` header, unless their `Accept` explicitly refuses Markdown (`text/markdown;q=0`) or is malformed. It is off by default, requires `MARQUE_MARKDOWN = "true"` and a valid `MARQUE_SITE_ORIGIN`, and never applies to browsers, crawlers, or unnamed `MARQUE_MARKDOWN_BY_ACCEPT` clients.

   Markdown also needs `MARQUE_SITE_ORIGIN`, your site's exact public origin. Markdown names its source and resolves links with it, never with the request's own host, which can be a `workers.dev` or local address.

   ```toml
   # in the same [vars] block
   MARQUE_MARKDOWN = "true"
   MARQUE_SITE_ORIGIN = "https://kestrel.example"
   ```

   It must be an `http` or `https` origin without a path, query, fragment, or credentials. While it is missing or invalid, readers keep getting compact HTML and no error is raised, so check for `Content-Type: text/markdown` after you deploy. In code, pass `markdown: true` and `siteOrigin` to `createWorker()`. The variable replaces `siteOrigin`, an invalid `siteOrigin` throws a `TypeError`, and an invalid variable never falls back to it.

   To also tell readers about your site's own read-only GET endpoints, see [Read-only actions](#read-only-actions).

   Two more options are off by default. `MARQUE_MARKDOWN_BY_ACCEPT = "true"` also answers clients Marque has no name for when they prefer Markdown. `MARQUE_OBSERVE_AGENTS = "true"` counts more agents in analytics. See [Agents beyond the named readers](#agents-beyond-the-named-readers).

4. **Deploy** from a checkout of the full repository because the Worker imports `../../core/index.mjs` and `../../analytics/index.mjs`.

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

## Read-only actions

Marque can tell readers about public GET endpoints on your site, such as a product finder or an availability lookup, on the pages you choose. It is off by default. You list each endpoint, and core adds it to the compact HTML as a form and to Markdown under `## Actions`. Browsers, crawlers, and every other bypassed request still get your origin's exact response.

**Marque never calls an endpoint and cannot check it.** You are responsible for keeping it public, on the same site, safe to repeat, read-only, and working with a plain `GET`. Everything in the list is public, so never put a secret in it.

### Set up

1. **Enroll the page**, in the routes and in `MARQUE_PATHS`, as in [Setup](#setup). Do not enroll the endpoint.

2. **Add the list and your site's origin** in `[vars]`:

   ```toml
   [vars]
   MARQUE_PATHS = "/products"
   MARQUE_SITE_ORIGIN = "https://www.example.com"
   MARQUE_ACTIONS = '[{"path":"/products","title":"Check availability","endpoint":"/api/availability","fields":[{"name":"sku","label":"Product","type":"select","required":true,"options":[{"value":"desk","label":"Desk"},{"value":"chair","label":"Chair"}]},{"name":"store","label":"Store","type":"select","required":true,"options":[{"value":"north","label":"North"},{"value":"south","label":"South"}]}]}]'
   ```

   Each entry has `path`, `title`, `endpoint`, and `fields`, and can have `description` and `submit`. `endpoint` is root-relative. A field's `type` is `select`, `number`, or `checkbox`. [`core/README.md`](../../core/README.md#declared-actions-actions) owns the full format and its limits.

3. **Dry-run, deploy, and check that the action is there.** An invalid list raises no error, so look for the endpoint in both formats:

   ```sh
   URL=https://www.example.com/products
   curl -s -A "Claude-User/1.0" -H "Accept: text/html" "$URL" | grep -c "/api/availability"
   curl -s -A "Claude-User/1.0" -H "Accept: text/markdown, text/html;q=0.9" "$URL" | grep -c "/api/availability"
   curl -s "https://www.example.com/api/availability?sku=desk&store=north"   # the endpoint itself, without credentials
   ```

   The second command returns Markdown only with `MARQUE_MARKDOWN = "true"`. If it prints `0` while the first does not, see [Origins that serve their own Markdown](#origins-that-serve-their-own-markdown).

### Settings

| Variable | In code | Effect |
| --- | --- | --- |
| `MARQUE_ACTIONS` | `actions: [...]` | The list. Unset or empty keeps the code's list. Any other value replaces it, and `"[]"` means none. |
| `MARQUE_SITE_ORIGIN` | `siteOrigin` | Required for actions, **even with Markdown off**. Must be `https`, or `http` on `localhost`, `127.0.0.1`, or `[::1]` for local testing. Markdown names endpoints with it, never with the request's own host. In compact HTML the form's address stays root-relative. |
| `MARQUE_FETCH_HTML_FOR_ACTIONS` | `fetchHtmlForActions: true` | Off by default. See [below](#origins-that-serve-their-own-markdown). |
| `MARQUE_ACTION_IDS` | `actionIds: {...}` | Off by default. [Counts the pages served with each action](#count-the-actions-that-readers-see). |

What happens when something is wrong:

| Problem | `createHandleRequest()` | `createWorker()` option | `MARQUE_ACTIONS` |
| --- | --- | --- | --- |
| `null`, or a malformed list, such as an endpoint that is also a page with actions | Throws `TypeError` | Throws `TypeError` | No actions, and the code's list is not used |
| A page that is not enrolled, or an endpoint that is | Throws `TypeError` | No actions | No actions |
| No usable site origin | Throws `TypeError` | No actions | No actions |

- **All or nothing.** One bad entry turns off the whole list. Readers still get compact HTML or Markdown, without actions.
- **`MARQUE_PATHS` counts too.** The list is checked against the paths in effect, so removing a page that an action names turns off every action. Change the two together.
- A Worker cannot throw for a mismatch, because its paths and site origin may arrive in `env`.

### Large lists

Cloudflare allows [5 KB per variable](https://developers.cloudflare.com/workers/platform/limits/#environment-variables), and an action with several selects can take more than 1 KB. For a longer list, export the array from a `.mjs` file and replace the last line of `index.mjs`:

```js
import { actions } from "./my-actions.mjs";

export default createWorker({ actions, siteOrigin: "https://www.example.com" });
```

`MARQUE_ACTIONS = "[]"` still turns that list off without a code change. In TOML, a single-quoted string cannot contain an apostrophe, so write one inside the JSON as `\u0027`.

### Origins that serve their own Markdown

Some site builders, Framer among them, choose a format by `Accept`. When an origin answers `Accept` with its own `text/markdown` response, Marque does not rewrite it, and configured actions are skipped.

By default the Worker sends the reader's request on exactly as it came. Such an origin then answers readers that prefer Markdown with its own. Marque only rewrites HTML, so that answer passes through and **those readers never see the action**. To change that, turn on:

```toml
# in the same [vars] block
MARQUE_FETCH_HTML_FOR_ACTIONS = "true"
MARQUE_MARKDOWN = "true"
```

The Worker then asks the origin for `Accept: text/html`, but only when all of these hold:

- the request is one Marque may rewrite, and actions are on
- this exact page has an action
- the request's `Accept` names `text/markdown`
- it is not conditional (`If-Match`, `If-None-Match`, `If-Modified-Since`, `If-Unmodified-Since`)
- it is not signed (`Signature`, `Signature-Input`, `Signature-Agent`)

Every other request goes out untouched, browsers included. Core still sees the original `Accept`, so a reader that prefers Markdown gets Marque's Markdown with the action.

Know the tradeoffs before you turn it on:

- Without `MARQUE_MARKDOWN`, those readers get compact HTML instead of the origin's Markdown.
- If core cannot rewrite the page, for example because it is over 2 MiB or not public, they get the origin's full HTML, not its Markdown.
- Cloudflare's cache does not separate copies by `Accept` by default. If you cache a page whose origin varies on it, one format can be served to everyone, with or without Marque. Check this before adding a Cache Rule.

If you need other conditions, leave the option off and pass your own `upstream`. It runs for **every** request that reaches the Worker, so it has to leave the others alone:

```js
import { shouldOptimize } from "../../core/index.mjs";
import { actions } from "./my-actions.mjs";

const paths = ["/products"]; // the pages that have an action
const KEEP = ["if-match", "if-none-match", "if-modified-since", "if-unmodified-since", "signature", "signature-input", "signature-agent"];

async function fetchPage(request) {
  const wantsMarkdown = /text\/markdown/i.test(request.headers.get("accept") || "");
  if (!wantsMarkdown || KEEP.some((name) => request.headers.has(name)) || !shouldOptimize(request, paths)) return fetch(request);
  const headers = new Headers(request.headers);
  headers.set("accept", "text/html");
  return fetch(new Request(request, { headers, redirect: "manual" }));
}

export default createWorker({ paths, actions, siteOrigin: "https://www.example.com", markdown: true, upstream: fetchPage });
```

This one covers the three named readers. With `markdownByAccept`, also pass `{ markdown: true, markdownByAccept: true }` to `shouldOptimize()`.

### Turn it off

Set `MARQUE_ACTIONS = "[]"` in `wrangler.toml` and deploy. Readers go back to the pages they got before, and no cache purge is needed, because actions are added after the cache.

- **Deleting the variable is not a rollback** if the code sets `actions`. The code's list comes back.
- Change `wrangler.toml` rather than the dashboard. A later `wrangler deploy` can overwrite a dashboard edit.
- `MARQUE_PATHS = "off"` still turns off everything Marque does.

### Limitations

- **A small page may get no action.** Marque never sends more bytes than the original. When the action does not fit in compact HTML, readers get ordinary compact HTML without it, or your origin's page if that is not smaller either. Readers that prefer Markdown can still get the action there if it fits, or else ordinary Markdown without it if that is smaller. Markdown without the action never replaces compact HTML that has it. No event says that an action was left out, so check for the endpoint in both formats after you deploy.
- **A form that is already on the page wins.** When one uses the same endpoint, core keeps it and does not add yours.
- **Clients that `markdownByAccept` adds never get compact HTML.** They get Markdown with the action if it fits, ordinary Markdown without it if only that is smaller than the original, or your origin's page.
- Requests to the endpoint go to your origin like any other. Your WAF, bot rules, and rate limits still apply and can block a reader.
- Analytics gains no field, and no event contains a title, endpoint, or field. Byte counts include the action.
- [Wrangler environments do not inherit `[vars]`](https://developers.cloudflare.com/workers/wrangler/environments/), so repeat these settings for staging.
- A `*` anywhere in a live value fails the offline config check in `verify.mjs`.

## Agents beyond the named readers

Two independent options cover clients other than `ChatGPT-User`, `Claude-User`, and `Perplexity-User`. Turning one on never turns on the other, and with both off nothing changes.

| Variable | In code | Effect | Needs |
| --- | --- | --- | --- |
| `MARQUE_OBSERVE_AGENTS` | `observeAgents: true`, or `analytics: { observeAgents: true }` | Lets analytics count agents beyond the three readers. Never changes a response. | [JSON lines, a callback, or the `MARQUE_AGENT_ANALYTICS` binding](#observed-agents-in-events). `MARQUE_ANALYTICS` does not store these agents. |
| `MARQUE_MARKDOWN_BY_ACCEPT` | `markdownByAccept: true` | Answers other clients whose `Accept` prefers Markdown with Markdown. | `MARQUE_MARKDOWN` and a valid `MARQUE_SITE_ORIGIN` |

Both variables are read per request. Exactly `"true"` turns an option on, exactly `"false"` turns it off even if the code turns it on, and anything else keeps the option set in code. If something an option needs is missing, the option does nothing and raises no error.

```toml
# in the same [vars] block
MARQUE_MARKDOWN = "true"
MARQUE_SITE_ORIGIN = "https://kestrel.example"
MARQUE_MARKDOWN_BY_ACCEPT = "true"
MARQUE_OBSERVE_AGENTS = "true"
```

- **Markdown or the original, never compact HTML.** `markdownByAccept` offers an unnamed client Markdown only. If the page cannot be converted, the client gets your origin's page.
- **Interactive agents and crawlers keep their page.** Agents that drive a browser (`Claude-Agent`, `Google-Agent`, `ChatGPT-Agent`) and search or training crawlers get your origin's exact response, unbuffered and with its headers unchanged, whatever they send in `Accept` and whether or not they are observed. Core makes that decision.
- **Same cache rules.** Markdown for an unnamed client is generated after the cache, like a reader copy, with `Cache-Control: private, no-store` and `Vary: User-Agent, Accept`. All the [bypasses](#how-the-cache-stays-clean) still apply.
- **Counting stays separate.** With only `markdownByAccept` on, Markdown served to an unnamed client is not counted. Turn on `observeAgents` to count it.

### Verification on Cloudflare

An agent's name in a request header is a claim anyone can make. **By default this adapter verifies nobody**, even when Cloudflare has.

The Workers runtime can report `request.cf.botManagement.verifiedBot`, `request.cf.botManagement.signedAgent`, and `request.cf.verifiedBotCategory`. Clients cannot forge these, but which ones you get depends on your Cloudflare plan and Bot Management, so check what your zone receives. None of them says *which* agent was verified. Core accepts verification only with the agent's exact family name. Taking that name from `User-Agent` or `Signature-Agent` would let any verified bot pass as another, so the adapter ignores these flags.

If your deployment can map a platform signal to one agent, pass `getAgentEvidence`. For example, an Enterprise Bot Management zone could map a detection ID that you have confirmed belongs to one agent:

```js
// Fill this from your own zone's data. The ID below is made up.
const FAMILY_BY_DETECTION_ID = new Map([[123456789, "ChatGPT-Agent"]]);

export default createWorker({
  observeAgents: true,
  getAgentEvidence(request) {
    const ids = request.cf?.botManagement?.detectionIds ?? [];
    const family = ids.map((id) => FAMILY_BY_DETECTION_ID.get(id)).find(Boolean);
    return family ? { host: { verified: true, family } } : undefined;
  },
});
```

- It can return `{ host: { verified: true, family } }`, `{ verifiedSignature }` or `{ verifySignature }` for a Web Bot Auth check, or `{ clientIp, ipRanges }` with ranges the provider publishes. `family` is one of core's `AGENT_FAMILIES`. Any other key is dropped.
- It gets the original request, with `request.cf`, and is asked at most once per request, whatever is on. `verifySignature` gets that same request, runs only if core needs it, and also at most once per request. It must be synchronous too: if it throws or returns a promise, it proves nothing.
- **It can only turn a request down.** Once you pass it, the Worker also uses it for the three named readers, even with both options off. A `Claude-User` request that your platform says is `GPTBot` gets your origin's page. No evidence makes a client a reader. `clientIp` and `ipRanges` only change `verification` in events, never a response.
- `analytics: { getAgentEvidence }` labels events only. It never affects which response is served, and it is ignored when the Worker has its own `getAgentEvidence`.
- Never take a family from a request header.
- It must be synchronous. If it throws or returns a promise, there is no evidence, and unnamed clients get the original page. Named readers are not affected.

## How the cache stays clean

- The Worker runs in front of Cloudflare's cache. This setup assumes output caching stays off for the Marque Worker, whatever the zone's own CDN settings are. Then only the Worker's `fetch()` subrequest to the origin uses Cloudflare's cache (keyed by URL), so browsers and readers share one cached origin copy. See [Workers cache](https://developers.cloudflare.com/workers/cache/) and [how Workers interact with the cache](https://developers.cloudflare.com/cache/interaction-cloudflare-products/workers/).
- Each reader copy is generated fresh after the cache with `Cache-Control: private, no-store` and `Vary: User-Agent` appended. Core removes `CF-Cache-Status`, `CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control`, `Vercel-CDN-Cache-Control`, `Surrogate-Control`, `Edge-Control`, `ETag`, `Content-Length`, and other stale headers from this transformed reader output only. The upstream subrequest's cache metadata is therefore never copied onto the rewritten `private, no-store` response, while pass-through browser responses keep their upstream `CF-Cache-Status`.
- Every request carrying credentials or sessions (`Authorization`, `Proxy-Authorization`, `Cookie`, `Cf-Access-Jwt-Assertion`, `Poppy-Session`), preview or draft headers (`X-Preview`, `X-Draft-Mode`, `X-Prerender-Revalidate`, `X-Vercel-Protection-Bypass`), framework navigation headers (`RSC`, `Next-Router-State-Tree`, `Next-Router-Prefetch`, `Next-Router-Segment-Prefetch`, `Next-Action`, `X-Nextjs-Data`, `X-Middleware-Subrequest`), query strings, `Range`, or any method other than `GET` passes straight through untouched. Core's `UNSAFE_REQUEST_HEADERS` owns the full list.

## Caveats

- A zone-wide or Cache Rule **Browser Cache TTL** override can rewrite `Cache-Control` both on cached origin HTML (changing `max-age`) and on Worker responses. Set Browser TTL to **Respect origin** (`browser_ttl` mode `respect_origin`) on any narrow Cache Rule, and exempt enrolled paths from zone-wide overrides, so the original `Cache-Control` and the reader `private, no-store` stay intact ([Cache Rules settings](https://developers.cloudflare.com/cache/how-to/cache-rules/settings/)). Confirm that `curl -s -o /dev/null -D - -A "Claude-User/1.0" "$URL"` returns `private, no-store`.
- Never store optimized responses with `caches.default.put()`, and never add `User-Agent` to `cf.cacheKey`. Cloudflare ignores `Vary: User-Agent`, so cache isolation relies on running the Worker in front of the cache together with `private, no-store`.
- Cache the origin subrequest only with narrowly scoped exact-path Cache Rules on approved public HTML. Never apply "Cache Everything" or other cache-all rules to dynamic, session, or credential paths.
- Cloudflare features that inject HTML after the Worker runs, such as Web Analytics or Real User Monitoring (RUM), change both the original and the compact bodies and break exact byte and SHA-256 verification. Turn off automatic HTML injection on just the staging hostname or test paths, for example with a Configuration Rule that enables **Disable Real User Monitoring (RUM)** (`disable_rum: true`, [Configuration Rules settings](https://developers.cloudflare.com/rules/configuration-rules/settings/)). Adding `Cache-Control: no-transform` to the source HTML is not a workaround, because Marque's core policy bypasses any response with `no-transform`.
- If you cannot add a narrowly scoped Configuration Rule, set the Worker variable `MARQUE_READER_NO_TRANSFORM = "true"` instead. It adds `no-transform` to generated reader copies only, HTML or Markdown, so browsers keep automatic analytics (RUM) while Cloudflare does not inject scripts into the reader copy. It is off by default, and the default reader `Cache-Control: private, no-store` is unchanged unless the value is exactly `"true"`. The tradeoff is that `no-transform` may also stop edge compression on that reader response, so compare wire sizes on the reader path before and after enabling it. Never put `no-transform` on the source HTML, because Marque bypasses any source response that carries it. While automatic analytics stay on for browser responses, any post-Worker change to browser HTML, even whitespace left around an injected script, makes the browser copy differ from the origin and can fail the strict byte checks in `verify.mjs`, so run pinned byte checks on a clean staging hostname or with an exact-path RUM exclusion.
- If your origin serves different HTML by `User-Agent`, those variants mix under the URL cache key. Marque assumes one shared origin HTML per enrolled URL.
- Workers Free allows roughly 10 ms of CPU time per request, and core's default 2 MiB `maxBytes` cap can exceed that budget on large pages (especially with Markdown conversion). On the Free plan, explicitly lower `maxBytes` when calling `core.optimize()` directly or remove any page that approaches that budget from the route list without widening routes.
- The Worker calls `ctx.passThroughOnException()` before running any Marque code so an unhandled exception falls back to the origin. Cloudflare does not document whether `passThroughOnException()` covers CPU-limit errors (1102), so drop slow pages from your routes.
- See [`core/README.md`](../../core/README.md#user-agents) for provider bot documentation and traffic boundaries.

## Opt-in response analytics

Analytics answers one question: when an assistant fetched an enrolled page for a person, did it get the compact copy? It is off by default. With it off, the Worker creates no collector and serves requests exactly as before. With it on:

- No public HTTP header or body changes, for readers or browsers.
- A sink that throws or rejects cannot break or change a response. The same goes for a missing or broken `ctx.waitUntil`.
- A returned promise is handed to `ctx.waitUntil` and never awaited, so async work does not delay the response. The synchronous part of a custom callback runs inline before the response returns, so keep it fast.

### What is counted

Each counted request produces one event with one result, for the response the Worker returned:

| Result | Meaning |
| --- | --- |
| `compact` | The reader got the compact HTML. |
| `original` | The reader got your origin's response unchanged. `reason` says why, for example `no_change`, `query_string`, or `cache_control_forbidden`. |
| `error` | Your origin answered `4xx` or `5xx`, or the fetch to it failed. |

**Compact share = `compact / (compact + original)`.** Errors are reported separately and are not part of the share.

- **Counted by default:** `GET` requests whose user agent names `ChatGPT-User`, `Claude-User`, or `Perplexity-User`, on an exact enrolled path. A user agent can be spoofed, so treat counts as an estimate of reader traffic.
- **Counted with `MARQUE_OBSERVE_AGENTS`:** also other agents Marque knows by name, crawlers included, unknown clients that prefer Markdown, and clients whose known agents contradict each other. The same exact paths apply, with at most one event per request. See [Agents beyond the named readers](#agents-beyond-the-named-readers).
- **Ignored by default:** browsers, search crawlers, training bots, other methods, paths that are not enrolled, and internal subrequests (`X-Marque-Bypass`, `X-Marque-Origin-Fetch`, `X-Middleware-Subrequest`).
- **Not counted:** an enrolled path that contains `%`, `\`, `<`, `>`, `"`, a backtick, an empty or dot segment, or non-ASCII characters. It is still optimized, but it is not a safe page ID.
- **Only requests that reach the Worker are counted.** In normal zone routing, an exact [Workers route](https://developers.cloudflare.com/workers/configuration/routing/routes/) without a `*` wildcard does not match a URL with a query string, so those requests bypass the Worker and go straight to your origin. `query_string` events appear only when such a request does reach the Worker, for example in local testing or with custom routing.
- **Bytes** are decoded UTF-8 HTML bytes before and after, not compressed bytes on the wire. They are `null` when Marque did not read the page as HTML, such as a private response, a request with a query string, or an error.

### What an event contains

```json
{"schema":"marque.response.v1","ts":"2026-12-21T17:51:16Z","environment":"production","adapter":"cloudflare","page":"/pricing","reader":"Claude-User","result":"compact","reason":"optimized","htmlBytesBefore":6412,"htmlBytesAfter":2345}
```

`page` is a path or alias you configured, never the requested URL. Everything else is a timestamp, a byte count, or a value from a fixed list. Events never contain URLs, query strings, raw user agents, header values, cookies, IP addresses, request IDs, HTML, or error messages.

With `MARQUE_MARKDOWN` or `MARQUE_METRICS` on, events can also carry a `metrics` object. With `MARQUE_OBSERVE_AGENTS = "true"`, every event has the `format` field [itself](#observed-agents-in-events), and gets `metrics` only with `MARQUE_METRICS`:

```json
{"schema":"marque.metrics.v1","format":"markdown","processingUs":null,"region":null,"compression":null,"compressedBytesBefore":null,"compressedBytesAfter":null}
```

- **`format`** is `html` or `markdown` for a compact page, and `null` for an original or an error.
- **`processingUs`** needs `MARQUE_METRICS = "true"`. It is how long Marque worked on the page, in microseconds. Timing starts in core's `onProcessingStart`, once your origin's whole response body has been read, so it includes neither the wait for the response headers nor the body download. **Expect `null` in production.** Workers [freeze the clock between I/O](https://developers.cloudflare.com/workers/runtime-apis/performance/), and this work is synchronous CPU work, so usually no time appears to pass. Marque then reports `null`, meaning unknown, never zero. It is also `null` when the hook did not run, such as for a bypassed request, an ineligible, unreadable, or empty page, or a core without the hook.
- **`region`** is always `null`. A Cloudflare location code says where a request arrived, not a region your Worker is set to run in, and Marque does not guess one from headers.
- **The compression fields** are always `null`, because Cloudflare compresses after the Worker.

Metrics reach JSON lines and callbacks only. The `MARQUE_ANALYTICS` columns below do not include them.

#### Observed agents in events

With `MARQUE_OBSERVE_AGENTS = "true"`:

- The three named readers keep `marque.response.v1`, now with two more fields: `agent` and `format`. `agent` holds `schema` (`marque.agent.v1`), `family`, `kind`, `verification`, and `prefersMarkdown`.
- Other known agents, and unknown clients that prefer Markdown, get a separate `marque.agent_observation.v1` event. It has `agent` and `format` too, but no `reader`.
- A client whose known agents contradict each other is recorded as an unknown agent, with `family` set to `null`. If it names one of the three readers, it stays a `marque.response.v1` event, with the reason `request_bypass`.
- `format` is `html` or `markdown` for a compact page, and `null` for an original or an error. When an event also has `metrics`, `metrics.format` repeats it.
- `verification` is `claimed` or `unknown` unless you supply [evidence](#verification-on-cloudflare).

| Destination | `marque.response.v1` (three named readers) | `marque.agent_observation.v1` (everyone else observed) |
| --- | --- | --- |
| `MARQUE_ANALYTICS_JSON`, `onEvent`, and `jsonLog` | Yes, with `agent` and `format` | Yes |
| Analytics Engine: `MARQUE_ANALYTICS` | Yes, without `agent` and `format` | No |
| Analytics Engine: `MARQUE_AGENT_ANALYTICS` | No | Yes |

The simplest way to see everything is `MARQUE_ANALYTICS_JSON = "true"`, one stream with both kinds of event. To store both in Analytics Engine, use [two bindings](#store-observed-agents-in-analytics-engine). With `MARQUE_ANALYTICS` as the only destination, `MARQUE_OBSERVE_AGENTS` records nothing new.

#### Count the actions that readers see

With [read-only actions](#read-only-actions) on, `MARQUE_ACTION_IDS` gives an action an alias for analytics, by its endpoint path:

```toml
# in the same [vars] block as MARQUE_ACTIONS
MARQUE_ANALYTICS_JSON = "true"
MARQUE_ACTION_IDS = '{"/api/availability":"check_stock"}'
```

In code: `createWorker({ actions, siteOrigin, analytics, actionIds: { "/api/availability": "check_stock" } })`. Each page served with that action then adds one `marque.action.v1` event, after the unchanged `marque.response.v1`:

```json
{"schema":"marque.action.v1","ts":"2026-12-21T17:51:16Z","environment":"production","adapter":"cloudflare","page":"/products","action":"check_stock","stage":"exposure","reader":"Claude-User","format":"html","outcome":null}
```

- **Analytics Engine never stores `marque.action.v1`.** Its columns are fixed, so both bindings, and `analyticsEngine` and `agentAnalyticsEngine` in code, drop these events without an error. Use `MARQUE_ANALYTICS_JSON`, or a callback or sink in `analytics`, such as the [HTTP](../../analytics/README.md), [queue](../../analytics/QUEUE.md), or [PostHog](../../analytics/POSTHOG.md) one. You can keep the bindings for response events next to it.
- **It counts pages served, not calls.** `stage` is always `exposure` here. Your site runs the endpoint, so it counts calls, results, and conversions itself, for example with the [same schema](../../analytics/README.md#action-events). Nothing joins these counts to one another or to a person.
- **Only what was served counts.** A page without room for its action, a page whose own form already uses the endpoint, an original page, and an error add nothing.
- **Only aliases leave the Worker.** An event never holds an endpoint, URL, parameter, header, or personal data. An action without an alias is not counted, and its endpoint is never used instead.
- **An alias** is up to 64 lowercase letters, digits, `_`, and `-`, starting with a letter. Invalid entries are ignored one by one, and never affect a page.
- **The variable replaces the code.** Unset or empty keeps `actionIds` from the code. Any other value replaces it, so `"{}"` and invalid JSON count nothing. `MARQUE_ANALYTICS_ENABLED = "false"` ignores the variable. In code, `actionIds` replaces `analytics.actionIds`.
- **`reader` is `null`** for a client that got Markdown through `MARQUE_MARKDOWN_BY_ACCEPT`. It is counted even without `MARQUE_OBSERVE_AGENTS`.

### Turn it on with Workers Analytics Engine

Uncomment the binding in `wrangler.toml` and deploy:

```toml
[[analytics_engine_datasets]]
binding = "MARQUE_ANALYTICS"
dataset = "marque_analytics"
```

These `[vars]` adjust it. Each is read per request from that deployment's own `env`:

| Variable | Effect |
| --- | --- |
| `MARQUE_ANALYTICS_ENV` | `"production"` (default when unset or empty) or `"test"`. Any other value is recorded as `"test"`, so a typo never inflates production numbers. |
| `MARQUE_ANALYTICS_JSON` | Exactly `"true"` also writes each event as a JSON line. |
| `MARQUE_ANALYTICS_ENABLED` | Exactly `"false"` turns off both bindings, `MARQUE_ANALYTICS` and `MARQUE_AGENT_ANALYTICS`, and the JSON lines without removing them. It does not turn off an `analytics` option set in code. |
| `MARQUE_METRICS` | Exactly `"true"` adds [serving metrics](#what-an-event-contains) to each event. Off by default, and does nothing without analytics. In code: `metrics: true`. |
| `MARQUE_OBSERVE_AGENTS` | Exactly `"true"` counts [agents beyond the named readers](#agents-beyond-the-named-readers). Off by default. The extra agents reach JSON lines, callbacks, and `MARQUE_AGENT_ANALYTICS`, never `MARQUE_ANALYTICS`. In code: `observeAgents: true`. |
| `MARQUE_ACTION_IDS` | JSON object from an action's endpoint path to an alias. Adds [`marque.action.v1` events](#count-the-actions-that-readers-see) to JSON lines and callbacks, never to a binding. |
| `MARQUE_ANALYTICS_PAGE_ALIASES` | JSON object from enrolled path to page ID, such as `'{"/pricing":"pricing"}'`. Aliases use ASCII letters, digits, and `_ . / -`. Invalid JSON and invalid aliases are ignored. |

Keep staging and `verify.mjs` traffic separate from production, because the verifier sends real reader requests. Set `MARQUE_ANALYTICS_ENV = "test"` on the staging deployment, use a separate dataset, or do both as in the commented `[env.staging]` example in `wrangler.toml`.

If you run `verify.mjs` offline, keep staging in a separate `wrangler.staging.toml` with its own Worker `name`, and deploy it with `wrangler deploy --config wrangler.staging.toml`. The offline checks require the live routes in `wrangler.toml` to equal `DEFAULT_PATHS`, so uncommenting staging routes there makes them fail.

### Store observed agents in Analytics Engine

`MARQUE_ANALYTICS` holds the three named readers only, so turning on `MARQUE_OBSERVE_AGENTS` never moves its counts or columns. Other observed agents go to a second, optional binding with **its own dataset**:

```toml
# in the [vars] block
MARQUE_OBSERVE_AGENTS = "true"

[[analytics_engine_datasets]]
binding = "MARQUE_ANALYTICS"
dataset = "marque_analytics"

[[analytics_engine_datasets]]
binding = "MARQUE_AGENT_ANALYTICS"
dataset = "marque_agent_analytics"
```

- **Nothing is lost or counted twice.** With both bindings, each event goes to exactly one of them. With `MARQUE_AGENT_ANALYTICS` alone, the three named readers are not stored.
- **Never point both bindings at one dataset.** Their columns mean different things, so queries over a shared dataset would mix them up. Marque cannot detect this, because a binding does not reveal its dataset's name.
- **It needs `MARQUE_OBSERVE_AGENTS`.** While that is off, this binding receives nothing.
- **In code**, pass `analytics: { agentAnalyticsEngine: dataset }`, with `observeAgents: true`. If the same binding is also in `env`, each event is still written once.

The settings above, including labels, aliases, and the kill switch, apply to both bindings. For staging, use a separate dataset such as `marque_agent_analytics_test`.

#### `MARQUE_AGENT_ANALYTICS` columns

`index1` is the agent's family, or `unknown` for an event that names none. New columns are only ever added at the end.

| Column | Field | Column | Field |
| --- | --- | --- | --- |
| `blob1` | `page` | `double1` | `count` (always 1) |
| `blob2` | `agentFamily` (empty when unknown) | `double2` | `compact` (1 or 0) |
| `blob3` | `agentKind` | `double3` | `original` (1 or 0) |
| `blob4` | `agentVerification` | `double4` | `error` (1 or 0) |
| `blob5` | `format` (empty when null) | `double5` | `prefersMarkdown` (1 or 0) |
| `blob6` | `result` | `double6` | `htmlBytesMeasured` (1 or 0) |
| `blob7` | `reason` | `double7` | `htmlBytesBefore` |
| `blob8` | `environment` | `double8` | `htmlBytesAfter` |
| `blob9` | `adapter` | `double9` | `htmlBytesSaved` |
| `blob10` | `schema` | | |

Visits by agent and page over the last 7 days, weighted for [sampling](#query-it):

```sql
SELECT
  index1 AS agent,
  blob4 AS verification,
  blob1 AS page,
  SUM(_sample_interval * double1) AS visits,
  SUM(_sample_interval * double5) AS preferred_markdown,
  SUM(_sample_interval * double2) AS got_markdown
FROM marque_agent_analytics
WHERE timestamp > NOW() - INTERVAL '7' DAY
  AND blob8 = 'production'
  AND blob10 = 'marque.agent_observation.v1'
GROUP BY agent, verification, page
ORDER BY visits DESC
```

### Data point layout

Positions are fixed, so saved queries keep working. New fields are only ever added at the end.

| Column | Field | Column | Field |
| --- | --- | --- | --- |
| `index1` | reader family | `double1` | `count` (always 1) |
| `blob1` | `page` | `double2` | `compact` (1 or 0) |
| `blob2` | `reader` | `double3` | `original` (1 or 0) |
| `blob3` | `result` | `double4` | `error` (1 or 0) |
| `blob4` | `reason` | `double5` | `htmlBytesMeasured` (1 or 0) |
| `blob5` | `environment` | `double6` | `htmlBytesBefore` |
| `blob6` | `adapter` | `double7` | `htmlBytesAfter` |
| `blob7` | `schema` | `double8` | `htmlBytesSaved` |

Each data point has a single index, the reader family. It is at most 15 bytes, well under the 96-byte limit. The byte columns are `0` when bytes were not measured, so divide byte totals by `htmlBytesMeasured`, not by `count`.

`double8` (`htmlBytesSaved`) is signed: `htmlBytesBefore - htmlBytesAfter` when measured, and `0` when unmeasured. Net savings therefore always match `htmlBytesBefore - htmlBytesAfter`, even if a custom adapter emits larger HTML.

This is the `MARQUE_ANALYTICS` layout. Only `marque.response.v1` events are written there. The columns of `MARQUE_AGENT_ANALYTICS` are different, so do not run the queries below on its dataset.

### Query it

Analytics Engine samples data at high volume. A stored row then stands for several events, and `_sample_interval` says how many. A plain `COUNT()` or `SUM(double2)` counts rows, not events, and comes out too low. **Weight every metric by `_sample_interval`**, as these queries do. Run them with the [Analytics Engine SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/).

Compact, original, and error counts by page and reader over the last 7 days:

```sql
SELECT
  blob1 AS page,
  blob2 AS reader,
  SUM(_sample_interval * double2) AS compact,
  SUM(_sample_interval * double3) AS original,
  SUM(_sample_interval * (double2 + double3)) AS delivered,
  SUM(_sample_interval * double4) AS errors
FROM marque_analytics
WHERE timestamp > NOW() - INTERVAL '7' DAY
  AND blob5 = 'production'
  AND blob7 = 'marque.response.v1'
GROUP BY page, reader
ORDER BY page, reader
```

**Compact share = `compact / delivered`** when `delivered > 0`. Errors stay outside the denominator, so a group with only errors has `delivered = 0` and no share.

To run it, save the query as `compact-share.sql` and post it to the SQL API with an API token that has the **Account Analytics: Read** permission. The share is computed from the returned rows:

```sh
# Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN first.
(cat compact-share.sql; echo "FORMAT JSON") |
  curl -sS -X POST "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/analytics_engine/sql" \
    -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" --data-binary @- |
  node -e '
    const { data } = JSON.parse(require("fs").readFileSync(0, "utf8"));
    console.table(data.map((row) => ({ ...row, compact_share: row.delivered > 0 ? row.compact / row.delivered : null })));
  '
```

Why readers got the original page or an error:

```sql
SELECT
  blob1 AS page,
  blob3 AS result,
  blob4 AS reason,
  SUM(_sample_interval * double1) AS events
FROM marque_analytics
WHERE timestamp > NOW() - INTERVAL '7' DAY
  AND blob5 = 'production'
  AND blob7 = 'marque.response.v1'
  AND blob3 != 'compact'
GROUP BY page, result, reason
ORDER BY events DESC
```

HTML bytes saved per page:

```sql
SELECT
  blob1 AS page,
  SUM(_sample_interval * double5) AS measured_events,
  SUM(_sample_interval * double6) AS html_bytes_before,
  SUM(_sample_interval * double7) AS html_bytes_after,
  SUM(_sample_interval * double8) AS html_bytes_saved
FROM marque_analytics
WHERE timestamp > NOW() - INTERVAL '7' DAY
  AND blob5 = 'production'
  AND blob7 = 'marque.response.v1'
GROUP BY page
ORDER BY html_bytes_saved DESC
```

### Without Analytics Engine

The event is plain JSON, so nothing ties you to Cloudflare's storage.

**JSON lines.** Set `MARQUE_ANALYTICS_JSON = "true"` to `console.log` one line per event. `wrangler tail --format json` wraps each line in `.logs[].message[]` next to Cloudflare's request metadata, so a raw tail dump is not valid `marque report` input. For a quick smoke check, unwrap it on the fly from `adapters/cloudflare`. Only Marque's events reach the disk:

```sh
file=$(mktemp)
npx wrangler tail --format json | jq --unbuffered -c '.logs[]?.message[]? | strings | fromjson? | objects | select(.schema == "marque.response.v1")' > "$file"
```

The `jq` filter keeps `marque.response.v1` only. To see [observed agents](#observed-agents-in-events) as well, change it to `select(.schema == "marque.response.v1" or .schema == "marque.agent_observation.v1")`.

Request an enrolled page as a reader, stop the tail with Ctrl+C, then summarize in the same shell:

```sh
node ../../cli/check.mjs report "$file"
rm "$file"
```

For staging (`MARQUE_ANALYTICS_ENV = "test"`), add `--environment test` to the report. If staging is a Wrangler environment, also add `--env staging` to the tail.

[Real-time logs](https://developers.cloudflare.com/workers/observability/logs/real-time-logs/) (`wrangler tail`) are temporary and can be sampled under high traffic, so they are not a durable history. To store the lines, enable [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) in your `wrangler.toml`:

```toml
[observability.logs]
enabled = true
invocation_logs = false
```

`invocation_logs = false` drops Cloudflare's per-request logs, which include request URLs. Cloudflare still attaches its own envelope and metadata to each stored line, separate from the fields Marque emits. If your logs are sampled, scale the counts yourself.

**Your own callback.** Replace the last line of `index.mjs`, passing a function or an options object:

```js
export default createWorker({ analytics: (event) => sendSomewhere(event) });
```

```js
export default createWorker({
  analytics: {
    onEvent: (event) => sendSomewhere(event),
    jsonLog: true,
    pageAliases: { "/pricing": "pricing" },
    environment: "production",
  },
});
```

Return the promise from async work so the Worker can hand it to `ctx.waitUntil`. The response never waits for it. A callback and the `env` settings can be used together. `MARQUE_ANALYTICS_ENV` and `MARQUE_ANALYTICS_PAGE_ALIASES` then override the labels set in code.

## Verification & staging runbook

`verify.mjs` checks the Worker without any dependencies (Node 22+). With no arguments it runs fully offline and makes no network requests.

```sh
node adapters/cloudflare/verify.mjs          # readable report
node adapters/cloudflare/verify.mjs --json   # machine-readable report
npm run verify:edge                          # same script, from the repository root
```

The offline run reports `mode: offline-simulation`. It drives the real Worker module against the offline Kestrel origin behind an in-memory shared cache, and checks cache isolation, content preservation, bypasses, rollback on the same cache, configured actions and turning them off, and `wrangler.toml` config. It is a local simulation, not evidence about the live Cloudflare CDN.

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

### Checking a deployment with actions or Markdown (`--actions`, `--site-origin`, `--markdown`)

`--phase on` compares reader pages byte for byte with what core produces, so a Worker with [actions](#read-only-actions) fails unless the script knows about them. Save the same JSON array in a file and pass it with the same site origin. If `MARQUE_MARKDOWN` is on, add `--markdown` to check both formats in one run:

```sh
node adapters/cloudflare/verify.mjs --base-url https://staging.example --phase on --path /products \
  --actions ./actions.json --site-origin https://www.example.com --markdown
```

- `--markdown` adds a reader that sends `Accept: text/markdown, text/html;q=0.9`, as real assistants do. Its answer must be byte for byte what core makes from the browser's HTML: Markdown, or compact HTML when core falls back to it. It must also be private, vary on `User-Agent` and `Accept`, and, as Markdown, carry `X-Content-Type-Options: nosniff`.
- This also checks [an origin that serves its own Markdown](#origins-that-serve-their-own-markdown), such as Framer. The run fails while the origin's Markdown still passes through, and passes once `MARQUE_FETCH_HTML_FOR_ACTIONS` is on.
- `--actions` and `--markdown` each need `--site-origin` and work without the other. All three are only for `--phase on`. `--phase before` and `--phase rollback` check your origin's HTML, which never has actions.
- The `--actions` file must be valid UTF-8. It may cover other pages too. The script exits `2` without echoing anything if the list is invalid, or if an endpoint in it is `--path`.
- `--site-origin` is the deployment's `MARQUE_SITE_ORIGIN`, which can differ from `--base-url`.
- The report's `actions` says how many entries `--path` has and whether they change the expected reader HTML. `changeReaderHtml: false` is not a failure. It means that core left the action out, usually because the page has no room for it or already has a form for the same endpoint.
- With `--markdown`, `actions` also has `markdownContentType`, the expected format for the reader that prefers Markdown, and `changeReaderMarkdown`, whether the list changes that answer.
- For a quick look without the script, use the `curl` commands in [Set up](#set-up).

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
- `MARQUE_ACTIONS = "[]"` turns off [actions](#turn-it-off) only.

After any rollback, confirm it with a fresh request by running `node adapters/cloudflare/verify.mjs --base-url https://staging.example --phase rollback`. To prove the origin is exactly as it was before the rollout, add `--baseline-sha256` with the `baseline.sha256` captured from `--phase before`. Any change to the origin HTML then fails the check. A poisoned shared cache that still serves compact HTML to browsers fails `--phase rollback` even without a pinned digest.

When rolling back a staged verification, leave the test Configuration Rule and exact-path Cache Rule in place while you remove the routes or disable the Worker. Run `--phase rollback --baseline-sha256` against the baselines pinned earlier, and only then clean up those test rules. No cache purge is needed.

## Tests

```sh
node --test adapters/cloudflare/cloudflare.test.mjs
```

Runs the shared Kestrel acceptance suite against real core, checks the default Worker export on `/pricing`, verifies that `wrangler.toml` routes match the enrolled paths with no wildcards, tests each bypass header, runs the opt-in analytics against fake sinks, checks agent observation, Markdown by `Accept`, and configured actions, and checks that the import graph uses Web APIs only. When `bun` is installed, the suite runs under Bun as well.

```sh
node --test integration/edge-verify.test.mjs
```

Tests `verify.mjs`: the offline simulation, argument validation, and every staging phase against a real loopback HTTP server (`127.0.0.1` only, no external network), plus the `cdnCacheProof` rules.
