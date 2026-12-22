# Marque

Marque is a self-hosted tool that gives AI assistants a smaller HTML version of your public pages. Browsers and crawlers get the original. You maintain one page at one URL.

A buyer asks an assistant, "How much is Pro for a team of ten?" Your pricing page says, "$49 per month for up to ten seats." A browser uses scripts and styles to lay out that page and run interactive controls. An assistant fetching the HTML can skip those scripts and styles and still read the prices, terms, and links. Marque strips that browser-only markup so the assistant gets a smaller, cleaner page with the same facts.

## Preview a page

Use Node.js 22 or newer. From the root of this repository, replace the example URL with a public page on your site. There's nothing to install.

```sh
node cli/check.mjs check https://example.com/pricing --preview
```

This makes one read-only request without changing your site, prints the compact HTML and a short summary, or explains why Marque skipped the page.

## Which pages work?

Marque only rewrites exact public paths you list when your server responds with `Cache-Control: public`. Requests with cookies, authorization headers or query parameters get the original.

Marque never runs JavaScript or CSS, so every important fact must appear in the initial HTML. Removing styles can also expose old plans or toggled prices hidden with CSS. Treat `User-Agent` as an unverified hint and use Marque on public pages only.

## Run it on your site

Marque runs on your own hosting and applies only to anonymous requests sending `ChatGPT-User`, `Claude-User`, or `Perplexity-User`.

Setup guides cover [static sites on nginx, Caddy, or Node](adapters/static/README.md), [Vercel and Next.js](adapters/vercel/README.md), [Cloudflare Workers](adapters/cloudflare/README.md), and [AWS CloudFront and Lambda](adapters/aws/README.md). Optional response reporting is covered in the [analytics guide](analytics/README.md).

More detail lives in the [CLI](cli/README.md), [core](core/README.md), [adapter comparison](integration/ADAPTER_ROUTES.md), and [release](release/README.md) guides. Marque is licensed under [AGPL-3.0-only](LICENSE).
