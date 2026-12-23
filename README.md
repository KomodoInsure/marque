# Marque

Marque is a self-hosted tool that gives AI assistants a smaller HTML version of your public pages. Browsers and crawlers get the original at the same URL.

A buyer asks an assistant, "How much is Pro for a team of ten?" Your `/pricing` page has the answer, "$49 per month for up to ten seats," along with scripts and styles that only a browser needs. Marque removes those, so the assistant reads the same facts in a smaller page.

Run Marque on your existing host and choose where, if anywhere, to send analytics. You don't need a Marque account or a separate server.

## Check a page

With Node.js 22+, run this from the repository root. Replace the example URL with a public page on your own site. There's nothing to install.

```sh
node cli/check.mjs check https://example.com/pricing
```

It makes one read-only request and prints a report showing the HTTP status and cache headers, what Marque removed, how many bytes it saved, what needs review, or why it skipped the page. Add `--verbose` for recorded safe headers, script names, and finding codes. Use `--preview-out page.html` to save the compact HTML to a file or `--preview` to print it to stdout.

## Install

Choose one integration for each page. They all use the same optimizer.

| Host | How it works |
| --- | --- |
| [<img src="assets/hosts/cloudflare.svg" alt="" width="24" height="24"> Cloudflare Workers](adapters/cloudflare/README.md) | A Worker handles the exact routes you list. |
| [<img src="assets/hosts/vercel.svg" alt="" width="24" height="24"> Vercel](adapters/vercel/README.md)<br>[<img src="assets/hosts/nextjs.svg" alt="" width="24" height="24"> Next.js](adapters/vercel/README.md) | Rewrites send assistants to a route handler. |
| [<img src="assets/hosts/aws.svg" alt="" width="24" height="24"> AWS CloudFront + Lambda](adapters/aws/README.md) | CloudFront sends assistants to a regional Lambda. |
| [<img src="assets/hosts/nginx.svg" alt="" width="24" height="24"> nginx](adapters/static/README.md)<br>[<img src="assets/hosts/caddy.svg" alt="" width="24" height="24"> Caddy](adapters/static/README.md)<br>[<img src="assets/hosts/nodejs.svg" alt="" width="24" height="24"> Node.js](adapters/static/README.md) | Your server picks from static pages prebuilt at deploy time. |
| [Custom Web handler](core/README.md) | Your code calls `optimize()`. |

## Limits

- Only anonymous `GET` requests from `ChatGPT-User`, `Claude-User`, or `Perplexity-User` qualify. `HEAD`, `POST`, and requests with cookies, authorization, or query parameters get the original.
- List exact, public paths. Runtime adapters require `Cache-Control: public`, while static prebuilds approve files at build time.
- No JavaScript or CSS runs. Facts must appear in the initial HTML, and CSS-hidden text can surface.
- `User-Agent` is an unverified hint anyone can fake.

## Optional reporting

Reporting is off by default. Turn it on to count compact, original, and error responses by page and assistant. Send events as JSON lines for `marque report`, to a custom callback, or to Cloudflare Workers Analytics Engine. nginx and Caddy logs need conversion before `marque report` can read them.

If you move from static nginx to Cloudflare Workers, you reconfigure routing and caches but keep the same event format and `marque report`. You can also change where events go without touching the optimizer.

Events omit the raw `User-Agent`, URL, query, headers, cookies, and IP.

Try `npm run demo:analytics` offline, then see the [analytics guide](analytics/README.md).

## Learn more

See the [CLI](cli/README.md), [core API](core/README.md), [routing and caching by host](integration/ADAPTER_ROUTES.md), and [release guide](release/README.md). [Contributing](CONTRIBUTING.md) explains why serving and analytics stay separate.

Licensed under [AGPL-3.0-only](LICENSE). See [icon credits](assets/hosts/README.md).
