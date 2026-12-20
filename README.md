<img src="assets/icon.svg" width="64" height="64" alt="">

# marque

Created in [T3 Code](https://t3.codes).

Marque is a self-hosted optimizer for public HTML. When a user-initiated AI reader (`ChatGPT-User`, `Claude-User`, `Perplexity-User`) requests a page you have enrolled, it gets a smaller copy of that page. Scripts, styles and fonts are removed. Prices, plan limits, links, tables, the canonical link and JSON-LD are kept. Everyone else gets your origin's response unchanged. You don't need a WAF, a managed account, AI calls or telemetry.

## Source checkout or packed library

This repository has two audiences:

- **A source checkout** (a clone of this repository) has everything: the quickstart demo and test suite below, the host adapters in [`adapters/`](adapters/), the Kestrel sample site in [`integration/`](integration/), the research prototypes in [`examples/`](examples/) and the icon in `assets/`.
- **The packed npm library** contains only the portable core: `core/*.mjs` runtime modules, `core/README.md`, `package.json`, this `README.md` and `LICENSE`. None of the demo, adapters, integration fixtures, examples, tests or assets are in it, so the commands and links below that point at those paths only work in a source checkout.

The package is `"private": true` and is **not published to any public npm registry**. To use the library in another project, pack it yourself from a source checkout and install the local tarball. Both steps work offline:

```sh
# in the marque source checkout
npm pack                                   # writes marque-0.0.0.tgz

# in your project
npm install /path/to/marque/marque-0.0.0.tgz
```

```js
import { isReader, shouldOptimize, optimize, optimizeHtml } from "marque";
// or the equivalent subpath export:
import { optimize as optimizeCore } from "marque/core";
```

See [`core/README.md`](core/README.md) for the API and packaging details.

## Quickstart

This section needs a source checkout. It requires Node 22 or later. You don't need to install anything or have network access.

```sh
node integration/demo.mjs           # offline summary against the Kestrel sample site; no port opened
node integration/demo.mjs --serve   # same, then serves it on 127.0.0.1:4173 for curl (Ctrl-C to stop)
node integration/demo.mjs --serve 0 # any free loopback port (or pass a port number)
npm test                            # all Node tests in core/, adapters/ and integration/
```

`npm run demo` is the same as the first command. `npm test` skips the research prototypes under `examples/`, which use other runtimes: [`examples/agent-edge`](examples/agent-edge/README.md) uses Bun, and [`examples/portable-history`](examples/portable-history/README.md) uses Python/`uv` with `jsonschema`.

The demo runs the real [`core/index.mjs`](core/index.mjs) in front of Kestrel, a fictional in-process site. The summary shows `/pricing` going from 1716 to 1181 bytes (31.2% smaller) and `/guides/migration` going from 1249 to 964 bytes (22.8% smaller), with every price and plan limit still present. It also shows that the excluded routes pass through byte for byte and that a shared cache only ever stores the origin HTML.

### See it with curl

With `node integration/demo.mjs --serve` running in another terminal:

```sh
H='^(HTTP|cache-control|vary|etag|last-modified|cdn-cache-control|surrogate-control|content-length)'
curl -s -o /dev/null -D - -A "Mozilla/5.0 Chrome/131" http://127.0.0.1:4173/pricing | grep -iE "$H"
curl -s -o /dev/null -D - -A "Claude-User/1.0"        http://127.0.0.1:4173/pricing | grep -iE "$H"
curl -s -A "Mozilla/5.0 Chrome/131" http://127.0.0.1:4173/pricing | wc -c
curl -s -A "Claude-User/1.0"        http://127.0.0.1:4173/pricing | wc -c
curl -s -A "Mozilla/5.0 Chrome/131" http://127.0.0.1:4173/pricing | grep -o '<style' | wc -l
curl -s -A "Claude-User/1.0"        http://127.0.0.1:4173/pricing | grep -o '<style' | wc -l
curl -s -o /dev/null -D - -A "Claude-User/1.0"        http://127.0.0.1:4173/app     | grep -iE "$H"
curl -s -A "Claude-User/1.0"        http://127.0.0.1:4173/app | wc -c
curl -s -A "Mozilla/5.0 Chrome/131" http://127.0.0.1:4173/app | wc -c
```

These are the observed results (Node 22.23.1):

| Request | Status | `Cache-Control` | `Vary` | Validators / CDN headers | Body bytes | `<style` |
| --- | --- | --- | --- | --- | --- | --- |
| `/pricing`, browser UA | 200 | `public, max-age=300` | `Accept-Encoding` | `etag: "pricing-v3"`, `last-modified`, `cdn-cache-control: max-age=3600`, `surrogate-control: max-age=3600` | 1716 | 1 |
| `/pricing`, `Claude-User/1.0` | 200 | `private, no-store` | `Accept-Encoding, User-Agent` | none (stripped) | 1181 | 0 |
| `/app`, `Claude-User/1.0` (excluded) | 200 | `public, max-age=300` | `Accept-Encoding` | unchanged | 305 (same as browser) | n/a |

`/account` (private, `Cache-Control: private, no-store`, 237 bytes) and `/old-pricing` (`301` to `/pricing`) also reach the reader exactly as the origin sent them.

## Which pages you can enroll

A page qualifies only if all of these are true:

- **Exact, reviewed paths.** You list each path, such as `/pricing`. Matching is case-sensitive and includes the trailing slash. There are no prefixes or wildcards.
- **Readable with JavaScript and CSS both turned off.** Prices, exceptions, footnotes, the content of inactive tabs and links must still make sense in plain HTML.
- **The origin response is a public HTML page.** It answers `GET` with HTTP `200` and `Content-Type: text/html` (UTF-8 or US-ASCII). It sends an explicit `Cache-Control: public` with no `private`, `no-store` or `no-transform`. It has no `Set-Cookie` and no HTTP `Signature` header.

Keep a page off the list if it depends on any of these:

- **Prices hidden or replaced with CSS.** Old, regional or A/B prices that only `display: none` hides would appear next to the real price once CSS is removed.
- **Caveats or tabs hidden with CSS.** Footnotes, "annual billing only" notes and inactive tab panels become visible without CSS. They may change the meaning of the page or put conflicting details side by side.
- **Content generated by JavaScript.** Text that a script renders, such as a price calculator, a client-rendered table or a single-page-app shell, is missing when scripts are removed.

The full rules are in [`core/README.md`](core/README.md).

## What is never rewritten

- **Private or personalized requests pass through untouched.** This covers any request with `Cookie`, `Authorization`, preview, draft or protection-bypass headers, `Range`, `Cache-Control: no-transform` or a non-empty query string. Core returns the origin response byte for byte.
- **Some origin responses pass through untouched.** This covers private, signed, non-`200` and non-HTML responses. Core returns these byte for byte too.
- **JavaScript-only and CSS-dependent pages stay off the list.** Kestrel's `/app` is a JavaScript shell with no facts until its script runs. `/pricing-estimator` uses CSS to hide conflicting prices, so stripping the CSS would show them side by side. As a safeguard, core also returns the original page if the body is empty, a JavaScript shell, malformed, binary or larger than 1 MiB.
- **Shared caches never mix the two versions.** A rewritten response carries `Cache-Control: private, no-store` and adds `User-Agent` to `Vary`. Stale validators (`ETag`, `Last-Modified`) and CDN cache headers are removed.

## The user-agent is only a format hint

`ChatGPT-User`, `Claude-User` and `Perplexity-User` tell Marque which format to send, nothing more. Anyone can send these strings. Marque does not verify them, and they are not access control. They never unlock private or personalized pages. That is why only public pages can be enrolled. Search crawlers, training bots and ordinary browsers get the origin page unchanged.

## Choose a host

You don't need a WAF, a managed account, AI calls or telemetry on any of these hosts. The static, AWS, Cloudflare and Vercel guides each cover setup and a one-step rollback. The adapters live in a source checkout, not in the packed library.

| Your site runs on | Adapter |
| --- | --- |
| Static build served by nginx, Caddy or a Node file server | [`adapters/static/README.md`](adapters/static/README.md) |
| AWS: CloudFront plus one regional Lambda (no ECS or EC2) | [`adapters/aws/README.md`](adapters/aws/README.md) |
| Cloudflare Workers, only if the hostname is already proxied by Cloudflare | [`adapters/cloudflare/README.md`](adapters/cloudflare/README.md) |
| Next.js / Vercel | [`adapters/vercel/README.md`](adapters/vercel/README.md) |

Reference:

- [`core/README.md`](core/README.md): the core API contract and offline packaging.
- [`integration/README.md`](integration/README.md): the Kestrel sample site and the cross-adapter acceptance suite.

## License

Marque is licensed under the GNU Affero General Public License v3.0 only (`AGPL-3.0-only`). See [`LICENSE`](LICENSE) for the full text.

## Research prototypes

[Public HTML for AI readers](examples/agent-edge/README.md) uses one edge function to remove scripts and styles from selected public pages while retaining facts, links and structured data.

[Portable customer history](examples/portable-history/README.md) shows how a self-hosted installation could import, replay and export a fictional account history.
