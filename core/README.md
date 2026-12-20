# Marque core

This is a portable optimizer for approved public HTML pages. When a user-initiated AI reader such as `ChatGPT-User`, `Claude-User` or `Perplexity-User` requests an enrolled page, it removes scripts, styles, stylesheet and preload links, and comments. It keeps the page's text, links, metadata and JSON-LD.

The core is plain ESM JavaScript. It has no dependencies and no `node:*` imports, and it uses only standard Web APIs (`Request`, `Response`, `Headers`, `URL`, `ReadableStream`, `TextEncoder`, `TextDecoder`). It runs unchanged on Node 22+, Cloudflare Workers, Vercel Edge Functions, Bun and AWS Lambda. It makes no network calls, no AI calls and no telemetry. The same input always produces the same output.

```js
import { isReader, shouldOptimize, optimize, optimizeHtml } from "marque";
// Equivalent: from "marque/core" (subpath export), or "./core/index.mjs" in a source checkout.

const paths = ["/pricing", "/guides/migration"];
export default {
  async fetch(request) {
    return optimize(request, await fetch(request), paths);
  },
};
```

## API

These signatures are stable for adapters.

| Export | Signature | Notes |
| --- | --- | --- |
| `isReader` | `(userAgent: unknown) => boolean` | Synchronous. Returns true only for the `ChatGPT-User`, `Claude-User` or `Perplexity-User` token, case-insensitive and on a token boundary. |
| `shouldOptimize` | `(request: Request, paths: string[]) => boolean` | Synchronous. Checks only the request side and never throws. |
| `optimize` | `(request, response, paths, options?) => Promise<Response>` | Returns either a rewritten Response or the original `response` object, unread. |
| `optimizeHtml` | `(html: string, options?) => string` | Synchronous string transform for static builds. Returns `html` unchanged when it does not transform. |
| `DEFAULT_MAX_BYTES` | `1048576` | The default size limit. |
| `READER_PATTERN_SOURCE` | `string` | The exact source of the reader RegExp: `(?:^\|[\s(;])(?:ChatGPT-User\|Claude-User\|Perplexity-User)(?=\/\|[\s;)]\|$)`. |
| `READER_PATTERN_FLAGS` | `"i"` | Case-insensitive and non-global, so `.test()` keeps no `lastIndex` state. |
| `UNSAFE_REQUEST_HEADERS` | `readonly string[]` | A frozen array of lowercase request header names that disable the rewrite (listed below). |

`isReader` is built from `new RegExp(READER_PATTERN_SOURCE, READER_PATTERN_FLAGS)`, so the two exports are the single source of truth. The pattern uses only ES5 syntax: a lookahead, but no lookbehind, named groups, `\p{...}` or `u`/`s` flags. That makes it safe to copy into CloudFront Functions (JavaScript runtime 2.0) and other runtimes that cannot import this module.

### Platforms that cannot import the core

On a platform such as a CloudFront Function, inline the two exported values at build time and check them like this:

```js
var READER = new RegExp(READER_PATTERN_SOURCE, READER_PATTERN_FLAGS); // values inlined at build time
var ua = (request.headers["user-agent"] || {}).value || "";
var unsafe = UNSAFE_REQUEST_HEADERS.some(function (h) { return h in request.headers; });
```

CloudFront lowercases viewer header names, so look them up directly against `UNSAFE_REQUEST_HEADERS`, which is lowercase. Cookies arrive in `request.cookies` rather than `headers.cookie`, so check both. These pre-checks only route the request. The final decision still belongs to `optimize()` or the same response checks.

`options` is `{ maxBytes?: number, minTextLength?: number }`. Values that are not positive integers fall back to the defaults: 1 MiB and 20 visible characters.

A user-agent is only a format hint, and anyone can send one. Leave access control at the site. Search crawlers (`OAI-SearchBot`), training bots (`GPTBot`, `ClaudeBot`, `PerplexityBot`), ordinary browsers and look-alike strings (`NotChatGPT-User`, `Claude-UserPreview`) all get the original page.

## Eligibility

### Request (`shouldOptimize`)

The request must meet all of these conditions:

- The method is exactly `GET`, so `HEAD` and every other method are excluded.
- `url.pathname` equals one of `paths` exactly. Matching is case-sensitive and checks the trailing slash, so it does no prefix or percent-decoding matching. URL parsing normalises dot segments first, so `/guides/../pricing` is `/pricing`.
- The URL has no query parameters: `url.search` must be `""`. An empty trailing `?` counts as no parameters, so `/pricing?` and `/pricing?#plans` match `/pricing`. Upstreams such as CloudFront Functions (`event.request.querystring`) can't tell those apart anyway. Any non-empty query is rejected, including `?a`, `?=`, `?=1` and `?&`. `/pricing/?` is still rejected because its path is `/pricing/`. A fragment doesn't matter.
- The request has none of these headers: `cookie`, `authorization`, `proxy-authorization`, `range`, `if-range`, `poppy-session`, `x-prerender-revalidate`, `x-prerender-revalidate-if-generated`, `x-vercel-protection-bypass`, `x-vercel-set-bypass-cookie`, `x-draft-mode`, `x-preview`, `x-preview-token`, `cf-access-jwt-assertion`, `cf-access-client-id`, `cf-access-client-secret`, `rsc`, `next-router-state-tree`, `next-router-prefetch`, `next-router-segment-prefetch`, `next-action`, `x-nextjs-data` or `x-middleware-subrequest`. That is 23 names, in the order `UNSAFE_REQUEST_HEADERS` lists them. The last seven are Next.js / React Server Components framework headers: they mark RSC payload fetches, router prefetches, server actions, `getServerSideProps` data requests and middleware sub-requests, none of which is a full public HTML page load. They live in the core list, so every adapter that reads `UNSAFE_REQUEST_HEADERS` (or calls `shouldOptimize`) gets them without a framework-specific list of its own.
- Request `Cache-Control` has no `no-transform` directive and is well formed (see [Cache-Control parsing](#cache-control-parsing)). Directives are parsed, so `x-no-transform` doesn't count, and a quoted value such as `ext="a, no-transform"` is a value, not the directive. A malformed value fails closed: the request is not optimized.
- `isReader(request.headers.get("user-agent"))` is true.

### Response (`optimize`, checked before reading the body)

The response must meet all of these conditions:

- The status is `200`.
- The `Content-Type` essence is `text/html`. If a `charset` parameter is present, it must be a UTF-8 label or `us-ascii`/`ascii`. Any other charset, such as ISO-8859-1, Shift_JIS, windows-1252 or UTF-16, bypasses the rewrite.
- The response has no `Set-Cookie`, `Signature` or `Signature-Input` header.
- `Cache-Control` contains the `public` directive and none of `private` (including `private="..."`), `no-store` or `no-transform`. A missing or empty `Cache-Control` bypasses.
- `CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control`, `Vercel-CDN-Cache-Control`, `Surrogate-Control` and `Edge-Control` contain none of `private`, `no-store` or `no-transform`.
- None of these cache headers is malformed (see [Cache-Control parsing](#cache-control-parsing)). A malformed `Cache-Control` or CDN cache header bypasses (fails closed).

### Cache-Control parsing

`Cache-Control` and the five CDN cache headers are parsed with one strict RFC 9111 §5.2 parser, `parseDirectives(value)` in `policy.mjs` (exported from `policy.mjs` for adapters, not from `index.mjs`). The grammar is a comma-separated list of `token [ "=" ( token / quoted-string ) ]`, with optional spaces or tabs around elements and empty elements allowed (`max-age=0,,no-transform`). Quoted strings may contain commas, semicolons and `\` escapes, so `no-cache="Set-Cookie, Authorization"`, `content="ESI/1.0"` and `ext="a\,b;\"c\\d"` are all valid. Names are compared case-insensitively.

Any deviation marks the whole value malformed and yields no directive names: a `"` where a directive name belongs (`public, "private"`), an empty name (`=1`) or value (`ext=`), a `"` or `\` in an unquoted value (`ext=a"b`), anything other than whitespace between a value and the next comma (`ext="foo"bar`, `foo bar`), an unclosed quoted string or a dangling backslash. This matters for **even** numbers of stray quotes too. `Headers` joins repeated header lines with `, `, so `Cache-Control: public, ext="unclosed` plus `Cache-Control: private, other="unclosed` becomes `public, ext="unclosed, private, other="unclosed`, where a quote-parity check would read `private` as quoted text. Every security decision fails closed on a malformed value. `directives(value)` is still exported as a `Set` of names for backward compatibility; it is empty for a malformed value.
- `Content-Length`, if present, is a plain decimal integer no larger than `maxBytes`. A malformed `Content-Length` bypasses.
- The body exists and is neither used nor locked.

`Content-Encoding` is deliberately not checked: `fetch()` in Workers, Node and Bun decodes the body but keeps the header (for example `Content-Encoding: gzip` or `br` on an already-decoded body). Such responses are optimized normally, `maxBytes` applies to the decoded bytes, and `Content-Encoding` is removed from the rewrite. Compressed bytes that were not decoded are caught by the body checks below.

**Raw, non-`fetch()` origins:** body sniffing reliably catches gzip and zstd, and catches Brotli and deflate streams that contain a control byte early (most do, including Brotli's uncompressed meta-block header `10 11 10 ...`). It cannot prove that an arbitrary byte stream is not compressed. An adapter that wraps a raw origin (a Lambda payload, a framework handler, a file read, a proxy that does not decode) must pass `optimize` a decoded body, or bypass responses with a `Content-Encoding` other than `identity` itself, rather than rely on sniffing alone.

### Body (`optimize`)

- `optimize` reads the body from `response.clone()` and stops at `maxBytes`. If a streamed or chunked body without `Content-Length` grows past the limit, it cancels the clone's reader and returns the original. A read error does the same.
- Each chunk is checked as it arrives, so an undecoded stream is abandoned on its first chunk instead of being buffered up to `maxBytes`. The body bypasses if it starts with a gzip (`1f 8b`), zstd (`28 b5 2f fd`) or UTF-16 BOM signature (detected even when split across chunks), or contains any C0 control byte other than tab, LF, FF and CR (`00`–`08`, `0b`, `0e`–`1f`) or DEL (`7f`). NUL is one of these. (The tee behind `clone()` may read one chunk ahead of the chunk that is checked.)
- It bypasses a body that is not valid UTF-8 (fatal decoding).
- With `charset=us-ascii`, any byte above `0x7f` bypasses.
- With no header charset, the first 1024 characters are prescanned like a browser's encoding prescan: comments are skipped, other tags are skipped attribute-aware, and only real `<meta>` start tags count, through their `charset` attribute or `http-equiv="content-type"` plus the `charset=` parameter of `content`. Any declared charset that is not UTF-8 bypasses. `<meta charset="us-ascii">` (or `ascii`) is accepted only when every byte is `0x7f` or below, the same as `Content-Type: text/html; charset=us-ascii`. Text such as `<meta name="description" content="... charset=iso-8859-1 ...">` or a commented-out `<meta>` is ignored.
- If the transform falls back, or the output equals the input, `optimize` returns the original response. A page with nothing to remove keeps its shared-cache headers.

Every bypass or fallback returns the same `response` object, with its body unread. `optimize` never throws.

### Telling a pass-through from a rewrite

- **`optimize`:** `result === response` for every bypass, fallback or no-op, and the original body is still unread. `result !== response` only when the HTML was actually transformed.
- **Adapters that consume the body**, for example to build a Lambda Function URL payload or re-wrap a `Response`: capture `const transformed = result !== response;` before you read or rebuild `result`. Headers alone can't always tell. An ineligible private origin page may already carry `Cache-Control: private, no-store` and `Vary: User-Agent`. For an eligible `public` origin page, a rewrite is also visible from `private, no-store`, `User-Agent` in `Vary` and the stripped stale headers, but the identity check is the reliable signal.
- **`optimizeHtml`:** `optimized !== html` exactly when the page was transformed.

## Rewritten responses

The rewrite creates a new `Response` with status 200 and the original `statusText`. It copies all headers and then makes these changes:

- **Deleted:** `content-length`, `content-encoding`, `etag`, `last-modified`, `accept-ranges`, `content-md5`, `digest`, `content-digest`, `repr-digest`, `cdn-cache-control`, `cloudflare-cdn-cache-control`, `vercel-cdn-cache-control`, `surrogate-control`, `edge-control`, `expires`, `age` and `pragma`.
- **Set:** `cache-control: private, no-store`.
- **`Vary`:** `User-Agent` is appended once, compared case-insensitively. Existing values stay, so `Accept-Encoding` becomes `Accept-Encoding, User-Agent`, and `Vary: *` stays as it is.
- **Preserved:** every other header, including `Content-Type`, `Content-Language`, `X-Robots-Tag` and `Link`.

After a successful rewrite, `optimize` cancels the original response's body to release the buffered tee branch.

Run `optimize` before any shared cache of the final response, and confirm that alternating browser and reader requests each get the right version.

## The HTML transform

The transform is a small deterministic tokenizer that follows the WHATWG tokenizer states it needs. These are data, tags with quoted attributes (a `>` inside quotes doesn't end the tag), comments (`<!-->`, `<!--->` and `--!>`), RCDATA (`title`, `textarea`), RAWTEXT (`style`, `xmp`, `iframe`, `noembed`, `noframes`), `plaintext`, and script data with its escaped and double-escaped states.

It removes:

- `<script>` elements, except when `type` is `application/ld+json`. That match is case-insensitive, trimmed and allows `;` parameters. JSON-LD is kept byte for byte, even when it contains `<!--`, `<style>` or `</style>`.
- `<style>` elements.
- `<link>` elements whose `rel` token list contains `stylesheet`, `preload` or `modulepreload`. This includes `rel="alternate stylesheet"`.
- Comments in normal content. Comment-like text inside `<title>`, `<textarea>`, RAWTEXT elements, JSON-LD and attribute values is untouched.

It keeps everything else verbatim, including the doctype, `<title>`, `<meta>`, `<link rel="canonical">` and other links, headings, tables, lists, `<details>`, `<small>`, `<noscript>` content and all attributes (`href`, `alt`, `aria-*`). A stray `<` or `>` in text, such as `< 5 seats` or `> $100`, is treated as text.

It returns the input unchanged in these cases:

- The input is not a string, is empty, is larger than `maxBytes` in UTF-8 bytes, or contains NUL.
- The input is malformed, meaning end of file arrives inside a tag, comment, doctype, `<script>`, `<style>`, `<title>`, `<textarea>`, another raw-text element or an inert `<template>`. The transform falls back rather than drop the rest of the page.
- The page looks like a JavaScript shell. Visible text outside `<noscript>`, `<script>`, `<style>`, `<title>` and comments has fewer than `minTextLength` letters, digits or currency symbols, or (only when a non-JSON-LD `<script>` was removed) has fewer than 200 such characters and says "enable JavaScript", "JavaScript is required" or something similar. Negated phrasing such as "no JavaScript is required", "does not require JavaScript", "you don't need to enable JavaScript", "no need to enable JavaScript" or "works without JavaScript" does not count. This catches `<div id="root"></div><script src="/app.js">`, `__next` shells whose only text is in `<noscript>`, and "Loading…" stubs. The short pricing fixture from `examples/agent-edge` is still rewritten.

A plain `<template>` is inert: browsers never render its contents without script. Its contents, including `<script>`, `<style>`, stylesheet links and comments, are kept byte for byte, and its text never counts as visible text. So a `<div id="root"></div><template>…prices…</template><script src="/app.js">` page is still treated as a JavaScript shell and returned unchanged. The tokenizer still follows raw-text, script and comment boundaries inside the template, and an unclosed `<template>` falls back. A Declarative Shadow DOM `<template shadowrootmode="open|closed">` does render without script, so it is handled like normal content. The value must be exactly `open` or `closed`, compared ASCII case-insensitively: `shadowrootmode=""`, `shadowrootmode=" open "` or `shadowrootmode="invalid"` is a plain inert template, as in browsers. In a Declarative Shadow DOM template, text counts and its styles and scripts are removed (unless it sits inside an inert template).

`<svg>` and `<math>` get light handling: CDATA sections are kept, `title` is not RCDATA there, and self-closing `<script/>` and `<style/>` are removed. A `<style>` or `<script>` inside them is tokenized as foreign content, so its closing tag is searched for outside CDATA sections and comments: `<svg><style><![CDATA[ a::after{content:"</style>"} ]]></style>` is removed whole. An unclosed CDATA section or comment there falls back. The transform does not model HTML integration points (`foreignObject`) or foreign-content breakout tags. It does not decode character references in `type` or `rel` values.

## What to enroll

The transform only removes markup. It does not run CSS or JavaScript, so a reader sees exactly what the HTML source says. Before you enroll a page, check that its source alone tells the truth:

- **CSS-only hidden or stale content.** Text hidden with CSS (`display:none`, a `.hidden` class, a collapsed price variant) stays in the HTML and becomes visible once the stylesheet is removed. A stale price kept in the markup and hidden by CSS, or a monthly and an annual price toggled by a class, will both be read.
- **CSS-hidden caveats and tabs.** Conversely, caveats, footnotes or tab panels that are only shown by CSS are present and readable, but lose their visual grouping. Make sure each one makes sense in document order.
- **JavaScript-generated content.** Prices, tables or terms inserted by script (client-side rendering, A/B tests, currency or region switching, content in an inert `<template>` cloned by script) are not in the rewrite. The shell detector catches near-empty pages, not a page whose important parts come from script. Enroll only pages whose facts are in the server HTML.

## `optimize` compared with `optimizeHtml`

- `optimizeHtml` has no request or HTTP context. It assumes the caller already approved the route at build time, so it skips the user-agent, method, path, query, cookie, header, status, Content-Type, charset and Cache-Control checks. It also never changes headers. When you serve its output, set the cache headers yourself: a static file for readers should be a separate variant, not the shared browser page.
- `optimizeHtml` receives a decoded string, so the byte-level checks (gzip/zstd magic numbers, UTF-16 BOM, C0 control bytes, invalid UTF-8, us-ascii high bytes, `<meta charset>`) don't apply. Only the NUL check remains.
- Both share the same tokenizer, size limit (UTF-8 bytes), malformed-input fallback and shell detection. For the same HTML, `optimize` returns the same body that `optimizeHtml` returns.
- `optimize` returns the original `Response` object when nothing changes, and `optimizeHtml` returns the original string.

## Develop and test

You need Node 22 or later. There are no packages to install and everything runs offline.

```sh
npm test
```

`npm test` runs `core/scripts/run-tests.mjs`. The script recursively finds every `*.test.mjs` under `core/`, `adapters/` and `integration/` (nested directories included, `node_modules` excluded), skips any directory that doesn't exist, and runs them with `node --test`. If it finds no test files at all, it exits with status 1 rather than reporting success. It skips `examples/`, which holds separate research prototypes on other runtimes: Bun for `examples/agent-edge` and Python/`uv` with `jsonschema` for `examples/portable-history` (see `examples/agent-edge/README.md` and `examples/portable-history/README.md` in a source checkout). Arguments are passed through, for example `npm test -- --test-reporter=spec`.

`core/scripts/` is a development helper and may use `node:*`. `core/portability.test.mjs` checks that every runtime module reachable from `core/index.mjs` imports only sibling modules, with no `node:*`, `require` or Node-only globals.

### Packaging

```sh
npm pack --dry-run
```

This works offline. The package is `"private": true` and is not published to a public npm registry: run `npm pack` in a source checkout and `npm install ./marque-0.0.0.tgz` (or its absolute path) in the consuming project. `package.json` `exports` maps both `"marque"` and `"marque/core"` to `core/index.mjs`, so either specifier imports the same eight exports.

The `files` field in `package.json` limits the tarball to `package.json`, the root `README.md` and `LICENSE` (npm always includes both), `core/README.md` and the runtime modules matched by `core/*.mjs` (`index`, `reader`, `policy`, `optimize`, `html`). Tests, `core/scripts/`, adapters, integration fixtures and examples are left out. The package has no dependencies of any kind and no native add-ons.
