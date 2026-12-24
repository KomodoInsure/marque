# marque measure

Requests one public URL as a browser and as an AI reader, then compares what
really crossed the wire: transferred bytes, decoded bytes and latency. It claims
savings only when the response headers also keep the reader's version away from
browsers. It needs nothing beyond Node 22+.

```sh
marque measure <http(s)-url> [options]
marque measure --help

# from a checkout
node cli/measure.mjs https://www.example.com/pricing --rounds 3
```

## Options

| Option | Notes |
|---|---|
| `--rounds <n>` | Rounds of three requests, `1..5`, default `1` |
| `--json` | JSON report on stdout instead of the text summary |
| `--user-agent <ua>` | Reader User-Agent, default `Claude-User/1.0`. Must name `ChatGPT-User`, `Claude-User` or `Perplexity-User`, in printable ASCII of at most 256 characters |
| `--timeout-ms <ms>` | Limit for each whole request, `100..60000`, default `10000` |
| `--max-bytes <n>` | Limit on transferred body bytes per response, `1024..16777216`, default `2097152` (2 MiB). The decoded limit is four times that, at most 16 MiB |
| `-h`, `--help` | Show help |

Options also accept `--name=value`, and `--` ends them. The URL must be `http:`
or `https:`, without credentials, a query string or a fragment, even an empty one.

## Exit codes

| Code | Meaning |
|---:|---|
| 0 | Every response was a readable 200. This says nothing about savings: a loss, a passthrough or failed header checks also exit 0 |
| 4 | A request failed or timed out, or a response was too large, unreadable or not a 200. The report still covers every other probe |
| 5 | Invalid arguments or URL |

## Requests

Each round sends three `GET`s to the same URL, one after another:

| Probe | User-Agent | Accept |
|---|---|---|
| `browser` | desktop Chrome | a browser's HTML `Accept` |
| `readerHtml` | the reader | `text/html` |
| `readerMarkdown` | the reader | `text/markdown` |

All three send `Accept-Encoding: br, gzip`. They send no cookies, no
`Authorization` and no custom headers. Redirects are never followed.

The reader is recognized by its User-Agent alone. A site that requires an
authenticated or signed reader may answer this command with 401, 403 or the
original page and still serve that reader correctly.

## Measurements

- **Wire bytes**: body bytes as transferred, still compressed. Response headers
  and chunk framing are not counted.
- **Decoded bytes**: body size after undoing `Content-Encoding`. Only `br`,
  `gzip` and `identity` are supported, and the body must really decode. Gzip or
  zstd data without a matching header is an error.
- **TTFB**: from sending the request until the response headers arrive.
- **Total**: until the last body byte arrives, before decompression.

Every request opens its own connection, so both times include DNS, TCP and TLS
setup. The browser goes first in each round, so DNS lookup and cold starts can
count against it. Use several rounds before reading much into latency.

`p50` is the median and `p95` the nearest-rank percentile, over successful
samples only. Latency deltas are reader minus browser, so negative is faster.
The body of a response that is not a 200 is not read, so it has no byte counts.

## Classifications

Each comparison gets the first of these that applies. JSON uses these code names,
and `reason` says more. The text summary shows plain-language labels instead, such
as "Verified savings" for `served_savings`. It says bytes were saved only when
`savingsClaimed` is true and `isolation` is `private_no_store`. Every other
comparison shows both byte counts and a signed difference, reader minus baseline,
so negative means fewer bytes. Savings from public Markdown are labeled "Observed
savings", for the reason given under [Public Markdown](#public-markdown).

| Classification | Meaning |
|---|---|
| `error` | The reader's response failed: network, timeout, size limit, encoding or cut-off body |
| `status_error` | It was not a 200: `redirect`, `auth_required`, `access_denied`, `markdown_not_acceptable`, `http_4xx`, `http_5xx` or `status_not_200` |
| `skipped` | The browser's request failed (`baseline_failed`), returned Markdown (`baseline_returned_markdown`) or returned something else that is not HTML (`baseline_not_html`) |
| `mismatch` | Unexpected media type, or responses that changed between rounds |
| `passthrough` | The HTML reader got the browser's exact page |
| `unserved` | The Markdown request got HTML. See [HTML fallback](#html-fallback) |
| `unknown` | A different version was served, but header checks failed. Bytes are shown, savings are not claimed |
| `served_savings` | Checks passed and fewer wire bytes were transferred. Only here is `savingsClaimed` true |
| `no_savings` | Checks passed and wire bytes are equal |
| `loss` | Checks passed and more wire bytes were transferred, for example when smaller HTML lost its compression |

The comparisons are `readerHtmlVsBrowser`, `readerMarkdownVsBrowser` and
`readerMarkdownVsReaderHtml`. The last is `null` unless both reader requests
succeeded and the first returned HTML.

If the browser received Markdown in any round, no comparison claims savings, not
even between the two reader responses: the reader's version is evidently not kept
away from browsers. This can mean a poisoned cache or a misconfigured route.
`readerMarkdownVsReaderHtml` is then `skipped` with `baseline_returned_markdown`.
So are the other two when every round returned Markdown, unless the reader's own
response failed. When the other rounds returned HTML they are a `mismatch`.

### Changes between rounds

Each probe has `consistent` and `inconsistencies`, the list of what changed
between its rounds. Each comparison has the combined `inconsistencies` of its two
sides. The list is empty when nothing changed.

| Value | What changed |
|---|---|
| `status` | HTTP status |
| `error` | Error code, including error in one round and none in another |
| `media_type` | Media type |
| `encoding` | `Content-Encoding`, or whether the body decoded |
| `body` | Decoded body |
| `header_checks` | Header check result or issues |
| `cache_isolation` | `isolation`, for example `private, no-store` in one round and public in the next |

Any change makes the comparison a `mismatch` with reason `inconsistent_rounds`,
even when every round passed its own checks, unless an earlier classification
applies. The probe's `isolation` is then `null`. The text summary names the
changes on a `Varies:` line.

A page that differs on every request, for example by a nonce or timestamp,
cannot be recognized as a passthrough. With several rounds it is a `mismatch`.

### HTML fallback

When every Markdown request got HTML, `markdownFallback` is true and
`fallbackTarget` says which page it was:

| Value | Meaning |
|---|---|
| `original_passthrough` | The browser's page |
| `reader_html` | The HTML reader's page |
| `other_html` | A different page. Reported only when both other probes returned consistent HTML and neither matches |
| `inconsistent` | The fallback changed between rounds |
| `unknown` | No match, and at least one other probe failed, was not HTML or changed between rounds |

`fallbackTarget` is `null` when Markdown was served, a request failed, or some
rounds got Markdown and others HTML.

## Header checks

The probe decides which rules apply, never the body. The `browser` response is the
baseline and gets `baseline_*` issues. Both reader responses are variants and get
`variant_*` issues, even when a reader received the browser's exact page. A
browser response that is not HTML is not checked.

| Response | Requirements |
|---|---|
| Browser page | No `private` or `no-store` in `Cache-Control` or a CDN cache header |
| Original page sent to a reader | Any caching policy, public or `private, no-store`. If it is `private` or `no-store`, it must not also be `public` or `s-maxage`, carry a CDN cache header or come from a shared cache |
| Compact HTML | `Cache-Control` with both `private` and `no-store` and neither `public` nor `s-maxage`; `Vary` with `User-Agent` or `*`; no CDN cache header; not served from a shared cache |
| Markdown, private | `Cache-Control` with both `private` and `no-store` and neither `public` nor `s-maxage`; `Vary` with `Accept` or `*`; no CDN cache header; not served from a shared cache |
| Markdown, public | `Cache-Control` with `public`, `max-age`, `s-maxage` or `no-cache`; `Vary` with `Accept`; no sign that delivery depends on the User-Agent |

Every response must also be free of `Set-Cookie` and signatures, have a
non-empty body, and have no malformed `Cache-Control`, CDN cache header or
`Content-Length`. (Compact HTML may not carry a CDN cache header at all.)

A `Cache-Control` without any directive, such as an empty value or `,`, counts as
missing. Compact HTML and Markdown must have one.

A response counts as served from a shared cache when `Age` is not zero, or when
`X-Vercel-Cache`, `CF-Cache-Status`, `X-Nextjs-Cache` or `X-Cache` reports a hit
or a stale, prerendered, revalidated or updating copy.

`isolation` in JSON is `private_no_store` or `public_vary_accept` when the checks
of compact HTML or Markdown pass. It is `null` when they fail, for the original
page, and when it changed between rounds.

### Public Markdown

`Vary: Accept` keeps shared Markdown away from browsers only if the URL picks
Markdown by `Accept` alone. If the User-Agent also matters, a shared cache could
hand the reader's version to other clients. Markdown therefore needs
`private, no-store` (`variant_not_private_no_store` otherwise) when any of these
hold in the same round:

- its own `Vary` has `User-Agent` or `*`
- the `Vary` of the browser's or the HTML reader's response has `User-Agent` or `*`
- the HTML reader got a different body than the browser

`private` alone and `no-store` alone fail the same way, as does a `Cache-Control`
with only unknown directives.

Without any of these signs, public Markdown passes with `public_vary_accept`. The
command still sent `Accept: text/markdown` only with a reader User-Agent, so it
cannot rule out a User-Agent condition the site does not declare. JSON reports
`served_savings`, while the text summary says "Observed savings", states the
assumption and never says "verified" or "saved".

These checks read headers from a few requests. They do not prove how a cache or
edge network behaves, and nothing is assumed about how a response was produced.

## Privacy

Neither output includes the host, full URL, request User-Agent, bodies, redirect
targets, cookies or upstream error text. The pathname is shown with token-like
segments redacted. Response headers come from a fixed list with normalized
values, and `Set-Cookie` and signatures appear only as `present`. JSON includes a
SHA-256 of each decoded body. Usage errors never repeat the arguments.
