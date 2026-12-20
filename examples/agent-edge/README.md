# Public HTML for AI readers

[worker.mjs](worker.mjs) rewrites a site's own HTML in one pass. It uses the built-in HTMLRewriter in [Cloudflare Workers](https://developers.cloudflare.com/workers/runtime-apis/html-rewriter/) or [Bun](https://bun.com/docs/runtime/html-rewriter). No model, database, external rendering service or package install is needed.

Run the [fixture tests](worker.test.mjs) locally from this directory with `bun test`.

## Try it on a site

1. Pick a public page. Check the HTML with JavaScript and CSS disabled. Confirm prices, exceptions, inactive tabs and links still make sense. Add only reviewed paths to `pages`. The example expects `GET`, HTTP 200, `text/html` and explicit `Cache-Control: public`.
2. On Cloudflare, use the module as a [Worker route](https://developers.cloudflare.com/workers/configuration/routing/routes/) in front of an existing origin. In a self-hosted Bun handler, import `forReader` and return `forReader(request, await renderSite(request))`, where `renderSite` is your existing application.
3. Run the function before any shared cache of the final response. Cache the original page behind the function if needed. The rewritten response uses `private, no-store`. Confirm an alternating browser and agent request sees the right version both ways.

The default list matches user-initiated retrieval hints documented by [OpenAI](https://developers.openai.com/api/docs/bots), [Anthropic](https://support.claude.com/en/articles/8896518-does-anthropic-crawl-data-from-the-web-and-how-can-site-owners-block-the-crawler) and [Perplexity](https://docs.perplexity.ai/docs/resources/perplexity-crawlers). Anyone can send those strings. Leave access control at the site. Search crawlers, training bots and ordinary browsers get the origin page.

## Limits

The route list is the safeguard for JavaScript applications. The function cannot tell whether a page needs client rendering. If an enrolled route becomes a JavaScript shell, take it off the list. It also cannot tell which conflicting prices CSS hides. Keep interactive pages out of the pilot.

The transform preserves ordinary text, links, metadata and JSON-LD. Other script blocks, including serialized application data, are removed. Treat both versions as untrusted HTML. Test the buyer's final answer against the original page before drawing conclusions from smaller HTML.
