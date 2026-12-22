# Marque analytics

Answers one question per page and assistant: when an assistant fetched the page
for a person, how often did Marque serve the compact copy?

- **Counted:** `GET` requests from `ChatGPT-User`, `Claude-User` and
  `Perplexity-User` on the exact pages you configure. Nothing else is counted,
  so this is not site-wide analytics.
- **An estimate:** the assistant name comes from the `User-Agent`, an unverified
  hint that anyone can send.
- **Off by default:** nothing is recorded until you configure a destination.
- **Self-contained:** Marque needs no external API or database. Events go only
  where you send them.

## Try it offline

From a source checkout, with no setup and no network:

```sh
npm run demo:analytics
node integration/analytics-demo.mjs --jsonl | node cli/check.mjs report
```

The first command prints sample outcomes and their report. The second pipes the
same events through `marque report`, as you would with your own log.

## What an event means

An event records the response the adapter selected for one request: `compact`,
`original` or `error`. It does not show that the assistant received all of it,
read it or cited it. Requests that never reach the adapter, such as those a CDN
answers from its cache, are not counted.

## Record events

Each adapter has its own switch and setup steps:

- [Cloudflare Workers](../adapters/cloudflare/README.md#opt-in-response-analytics)
- [Vercel and Next.js](../adapters/vercel/README.md#opt-in-response-analytics)
- [AWS CloudFront and Lambda](../adapters/aws/README.md#opt-in-response-analytics)
- [Static sites on nginx, Caddy, or Node](../adapters/static/README.md#opt-in-response-analytics)

Adapter guides ship with the source checkout, not the npm tarball.

The common format is JSON lines, one event per line, which `marque report` reads
directly. nginx and Caddy logs need the converter in the static guide first.

**Count each request once.** Marque does not deduplicate events, so this part is
yours:

- Choose one destination per deployment. If you do send events to two, never
  merge both into one report.
- Wrap each handler once. Two collectors around the same request, such as an
  adapter's built-in analytics plus your own wrapper, record it twice.

### Your own handler

Create one collector per deployment and one tracker per request. `upstream` is
your existing function that returns the original page:

```js
import { optimize } from "marque";
import { createAnalyticsCollector } from "marque/analytics";

const paths = ["/pricing"];
const collector = createAnalyticsCollector({
  paths,
  environment: process.env.MARQUE_ENV, // unset = "production"; any other value = "test"
  jsonLog: true,                       // one JSON line per event through console.log
});

export function createHandler(upstream) {
  // waitUntil is optional, for example promise => ctx.waitUntil(promise)
  return async function handle(request, { waitUntil } = {}) {
    const tracker = collector.startRequest(request, { waitUntil }); // null when not counted
    try {
      const response = await optimize(request, await upstream(request), paths, {
        onDecision: snapshot => tracker?.observeDecision(snapshot),
      });
      tracker?.recordResponse(response);
      return response;
    } catch (error) {
      tracker?.recordError(error);
      throw error;
    }
  };
}
```

To handle events yourself, replace `jsonLog` with a callback:

```js
onEvent: event => console.log(JSON.stringify(event)),
```

- **Promises are not awaited.** The response does not wait for a promise your
  callback returns. Pass `waitUntil` if your platform provides one, so the work
  can finish after the response is sent.
- **Failures are isolated.** A callback that throws or rejects does not break
  serving. That event may be lost, and Marque does not retry it.
- **Keep callbacks cheap and non-blocking.** They run synchronously on the
  response path, so slow synchronous work delays the response.

Each counted request produces at most one event:

```json
{"schema":"marque.response.v1","ts":"2026-12-01T09:00:00Z","environment":"production","adapter":"custom","page":"/pricing","reader":"Claude-User","result":"compact","reason":"optimized","htmlBytesBefore":6412,"htmlBytesAfter":2345}
```

## Read the report

```sh
marque report [file] [--json] [--environment production|test|all]
```

Reads one local file of JSON lines, or stdin when no file or `-` is given.

- **share** is `compact / (compact + original)`, or `n/a` (`null` in JSON) when
  nothing was delivered.
- **errors** are failed responses: 4xx, 5xx or none at all. They are counted
  separately and never enter the share.
- **timestamps** (`timeSpan` in JSON) are the earliest and latest UTC times among
  the counted events. They are not a reporting window: the log may start earlier
  or end later. Left out (`null` in JSON) when nothing was counted.
- **By family** totals each assistant across all pages, before the detail per page.
- **html bytes** sums only responses with both a before and an after size. Other
  delivered responses are listed as `unmeasured`, not guessed. Sizes are decoded
  HTML, not bytes on the wire.
- **top reasons** says why pages were served as the original or failed.
- **environment** defaults to `production`. Excluded `test` events are still
  shown as a count.

| Exit code | Meaning |
|-----:|---------|
| 0 | Report printed, even if some lines were invalid |
| 4 | Input missing, unreadable or not a regular file |
| 5 | Bad arguments |

## Limits and privacy

- Events hold the page path or alias you configured, a timestamp, byte counts
  and fixed codes. They never hold a requested URL, query, IP address, header or
  raw `User-Agent`.
- The report is offline and read-only. Lines that are not valid events are
  counted as `invalid` and never printed.
- It reads at most 8 KiB per line, 1,000,000 lines and 256 MiB, and says so when
  it stops early. Beyond 200 pages or 32 reasons per row, the rest are grouped as
  `(other)` and `(other reasons)`.
