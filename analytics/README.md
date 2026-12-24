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

Both sizes are decoded UTF-8 bytes, not bytes on the wire:

- `htmlBytesBefore` is the original HTML.
- `htmlBytesAfter` is what was served, **HTML or Markdown**. The name is older than
  Markdown support, so do not read it as an HTML size.

### Serving metrics

An event can also carry an optional `metrics` object. It is off by default, and the
event is still `marque.response.v1`:

```json
{"schema":"marque.metrics.v1","format":"markdown","processingUs":1840,"region":"iad1","compression":"br","compressedBytesBefore":1710,"compressedBytesAfter":690}
```

The adapters have their own switches, listed in their guides. In your own handler, set
any of the fields directly on the last argument of `recordResponse(response, meta)`,
`recordBypassResponse(response, request, paths, meta)` or `recordError(error, meta)`:

```js
tracker?.recordResponse(response, { processingUs, region: process.env.MY_HOST_REGION });
```

A `format` on the decision given to `observeDecision` counts too. One field is enough
to add `metrics`, and all the others are then `null`. No other field is allowed, and a
value that does not fit becomes `null` without losing the event.

**`null` means not measured. It is never the same as `0`.**

| Field | Meaning |
|---|---|
| `format` | What was served: `html` or `markdown`. An original is never `markdown`, and an error has none |
| `processingUs` | Marque's own processing time in whole microseconds, up to one hour |
| `region` | Where the handler ran, such as `iad1` or `us-east-1` |
| `compression`, `compressedBytesBefore`, `compressedBytesAfter` | Estimated compressed sizes of the original and of what was served, both in `br` or both in `gzip`. All three or none |

- **`processingUs` is handler time only.** It is not the reader's time to first byte (TTFB)
  and leaves out delivery. Each adapter times a different piece of work, so compare within
  one adapter. On AWS and Cloudflare it starts once the origin's whole body has been read,
  so it includes neither the wait for the response headers nor the download. It is `null`
  when processing never started, such as for a bypass or an empty or oversized page.
- **The built-in adapters never report `0`.** Vercel, AWS, Cloudflare and Node static all
  round a positive interval to whole microseconds, at least `1`. They report `null` when the
  clock is unavailable, moves backwards or does not advance.
- **An explicit `0` from a custom or external producer is still a sample.** The wire format and
  `marque report` accept and count it, apart from `null`. Many of them can pull the percentiles
  low.
- **Expect `null` on Cloudflare Workers in production.** Workers move their clock only on
  I/O, and the timed work has none. That means unknown, never `0`.
- **`region` must come from the host's own runtime**, such as an environment variable the
  platform sets. Never copy it from a request or response header: a client can send
  anything, and an edge location is not where the handler ran.
- **The compressed sizes are a model, not a measurement.** They are computed when the page
  is built. They are not bytes seen on the wire, and your host may compress differently or
  not at all.

Workers Analytics Engine has no columns for `metrics`, and nginx and Caddy logs cannot
carry them.

#### Turn metrics on safely

A version of Marque from before `metrics` rejects an event that has them. An older
HTTP collector or ingress answers `400`, which is final, and the event is lost.

**To turn them on**, upgrade everything that receives events first:

1. Upgrade the collector, the queue workers and forwarders, the PostHog sink and the machine
   that runs `marque report`.
2. Upgrade the HTTP ingress.
3. Then turn on metrics where events are made. Turning on Markdown also adds `metrics`, for
   the `format`.

**To roll back**, go the other way:

1. Turn both off where events are made, and wait until no older deployment serves traffic.
2. Empty every queue and outbox of events with `metrics`: pending, leased and dead-lettered.
3. Downgrade the HTTP ingress, then the workers and forwarders.
4. **Before you downgrade a self-hosted collector, stop it and archive `journal.jsonl` and
   `events.jsonl` together.** A collector from before `metrics` refuses to open files that
   contain such events, and stops with `corrupt_journal`.

[Events with metrics](./QUEUE.md#events-with-metrics) has the details for queues.

Events with and without `metrics` can share a log, a queue and a report.

## Reliable HTTP delivery

`createHttpSink` POSTs each event to a collector you run: best-effort delivery
with bounded retries and no durable local queue. Use it when you do not want your
counts to depend on a host's runtime logs. It is opt-in, works with any vendor or
none, and never fails a served response or makes it wait for the collector.

Import it from its own package path, `marque/analytics/http`. In a source checkout
that is `./analytics/http.mjs` from the repository root. `marque/analytics` never
imports it, so adapters stay lean when HTTP delivery is off.

```js
import { createAnalyticsCollector } from "marque/analytics";
import { createHttpSink } from "marque/analytics/http";

const sink = createHttpSink({
  url: () => process.env.MARQUE_ANALYTICS_URL,
  token: () => process.env.MARQUE_ANALYTICS_TOKEN,
  onError: ({ reason, status, attempts }) => console.warn("marque analytics", reason, status, attempts),
});

const collector = createAnalyticsCollector({ paths: ["/pricing"], onEvent: sink });
// Per request: collector.startRequest(request, { waitUntil })
```

**Pass `waitUntil`**, as in [Your own handler](#your-own-handler). Without it, many
platforms stop the work once the response is sent.

- **Vercel Edge and Cloudflare Workers** provide `waitUntil`, but limit how long the
  work may run. The Vercel preset's HTTP delivery is bounded best effort by design,
  with no durable local queue.
- **AWS Lambda** has no `waitUntil` and can freeze as soon as the handler returns
  its response. An HTTP call that nothing awaits can stop mid-flight, or be lost
  when the environment shuts down.
- **Any host:** `onEvent` takes your own callback, so you can write to a queue at
  the emitter instead. See [Using a durable queue](#using-a-durable-queue).

Functions for `url` and `token` are read for each delivery, so you can rotate the
secret. If one is missing or invalid, that delivery fails without a request.
Fixed strings are checked at once, and `createHttpSink` throws if they are
invalid. The error never quotes them.

### What the collector receives

- **Body:** one `marque.response.v1` event as plain JSON, with no wrapper. Invalid
  events are never sent.
- **`Authorization: Bearer <token>`:** your runtime secret.
- **`Idempotency-Key`:** random for each event and the same on every retry. Two
  identical events get different keys.

The URL must be `https:` with no credentials or fragment. Redirects are refused.
For local tests, `allowLoopbackHttp: true` also allows `http:` to `127.0.0.1`,
`localhost` and `[::1]`.

### What counts as delivered

By default an event is delivered only when the response has **both**:

1. status `200`, `201` or `204`, and
2. an `Idempotency-Key` response header equal to the one sent.

The collector must store the event durably before it answers, and send the header
for new events and replays alike. A login page, a catch-all `200` or the wrong
endpoint therefore fails as `unconfirmed_ack`. `202` always fails as
`unconfirmed_status`, because accepted is not stored. `requireAckHeader: false`
accepts the status alone; use it only for a collector that cannot send the header.

### Retries and limits

Network errors, timeouts, `408`, `429`, `500`, `502`, `503` and `504` are retried.
Everything else is final. A `Retry-After` longer than the time left ends the
delivery instead of being ignored.

| Option | Default | Limits |
|---|---:|---|
| `timeoutMs` | 3000 | one attempt |
| `maxRetries` | 2 | attempts after the first |
| `maxTotalMs` | 10000 | all attempts and waits together |
| `baseDelayMs`, `maxDelayMs` | 200, 2000 | first and longest backoff |

- **Duplicates are possible.** If an ACK is lost, the event is sent again. The
  collector must drop repeats by `Idempotency-Key`.
- **Loss is possible.** Nothing is queued on disk. An event is lost if the
  collector stays down past the budget, or if the platform ends `waitUntil` work
  early. Keep `maxTotalMs` below your platform's limit.

### Using a durable queue

To survive collector outages, put a queue you run between the site and the collector.
`marque/analytics/queue` holds the producer and the worker, and `marque/analytics/redis`
connects them to Redis 6.2+ or Valkey. You bring the client, here `redis` 5 or later.

On the site, enqueue each event instead of POSTing it:

```js
import { createClient } from "redis";
import { createAnalyticsCollector } from "marque/analytics";
import { createQueueSink } from "marque/analytics/queue";
import { createRedisQueue } from "marque/analytics/redis";

const client = createClient({ url: process.env.MARQUE_QUEUE_REDIS_URL, disableOfflineQueue: true });
client.on("error", () => console.warn("marque queue: Redis connection failed")); // without this, Node exits
await client.connect();

const collector = createAnalyticsCollector({
  paths: ["/pricing"],
  onEvent: createQueueSink({
    queue: createRedisQueue({ client }),
    onError: ({ reason }) => console.warn("marque queue", reason),
  }),
});
// Per request: collector.startRequest(request, { waitUntil })
```

In a separate process, deliver them:

```js
import { createClient } from "redis";
import { createHttpSink } from "marque/analytics/http";
import { createQueueWorker } from "marque/analytics/queue";
import { createRedisQueue } from "marque/analytics/redis";

const client = createClient({ url: process.env.MARQUE_QUEUE_REDIS_URL, disableOfflineQueue: true });
client.on("error", () => console.warn("marque queue: Redis connection failed"));
await client.connect();

const worker = createQueueWorker({
  queue: createRedisQueue({ client, consumer: `worker-${process.pid}` }), // unique to each worker
  sink: createHttpSink({
    url: () => process.env.MARQUE_ANALYTICS_URL,
    token: () => process.env.MARQUE_ANALYTICS_TOKEN,
  }),
  onError: ({ operation, action, reason }) => console.warn("marque worker", operation ?? action, reason),
});
process.once("SIGTERM", () => worker.stop({ timeoutMs: 15_000 }));
await worker.start(); // until SIGTERM
await client.close();
```

- **Durability starts when the queue confirms the event.** If the queue is down, the event
  is lost and `onError` runs. The page is served as usual. The enqueue must finish too, so
  pass `waitUntil`.
- **Delivery is at least once.** The `Idempotency-Key` is created when the event is queued
  and stays the same on every redelivery, so the collector can drop repeats. It must
  remember keys for as long as the queue can redeliver.
- **Do not share the queue with a cache.** It needs a store that never evicts
  (`maxmemory-policy noeviction`) and that persists (`appendonly yes`). The default
  `appendfsync everysec` leaves a crash window of about one second; `always` syncs every
  write.
- **Plan for long outages.** `createQueueWorker` moves an event to the dead-letter stream
  after five failed deliveries, within about a minute. Raise `maxDeliveries` and
  `maxRetryDelayMs`, or set `maxDeliveries: null`. The ready-made worker command defaults to
  106 deliveries, roughly a day of exponential backoff under normal conditions, not a time
  guarantee. See [Size the retry horizon](./QUEUE.md#size-the-retry-horizon).

Other setups:

- **Edge hosts** such as Vercel with `--analytics-http` and Cloudflare Workers usually
  cannot reach Redis. Keep `createHttpSink` there and point it at the ready-made
  HTTP-to-queue ingress in
  [`examples/analytics-queue/`](../examples/analytics-queue/). The same folder has the
  worker as a command. The hop from the site to the ingress is still best effort.
- **AWS:** `marque/analytics/aws` sends to SQS or SNS and handles SQS batches in Lambda.
  See [AWS SQS and SNS](./QUEUE.md#aws-sqs-and-sns).
- **Postgres:** `marque/analytics/postgres` keeps events in a private table until they are
  delivered, and a cron job can forward them. `marque/analytics/ingress` is an authenticated HTTP
  endpoint that stores what `createHttpSink` sends, for Edge hosts that cannot reach a
  database. See
  [Postgres outbox and authenticated ingress](./QUEUE.md#postgres-outbox-and-authenticated-ingress),
  and [`examples/analytics-postgres/`](../examples/analytics-postgres/README.md) for ready-made
  serverless functions.
- **Any other queue** needs a [small driver](./QUEUE.md#write-your-own-driver).

[`QUEUE.md`](./QUEUE.md) is the full reference: what is retried, deferred or
dead-lettered, leases, sizing and operation.

### Diagnostics

`onResult` runs once per delivery, then `onSuccess` or `onError`. Each gets the
same frozen object:

```json
{"ok":false,"outcome":"failed","reason":"server_error","status":503,"attempts":3,"retries":2,"retryable":true,"durationMs":912,"idempotencyKey":"5b0c4c52-6a0e-4c0e-9c61-0d8f7f1f2a11","retryAfterMs":null}
```

It holds only fixed codes, numbers and the random key: never the URL, token,
headers, bodies or error text. `retryable` means the last failure was temporary,
not that Marque will try again. A callback that throws or rejects changes nothing.

### Run your own collector

[`examples/analytics-collector/`](../examples/analytics-collector/) in the source
checkout is a minimal Node collector that follows this contract. Its bearer token
can only add events. It writes them to a local `events.jsonl` for `marque report`
and has no remote endpoint for reading them back.

### Send events to PostHog

If you already have a PostHog project, `createPostHogSink` from `marque/analytics/posthog`
can replace `createHttpSink`, on the site or in a queue worker. It is opt-in and needs no
PostHog SDK. [`POSTHOG.md`](./POSTHOG.md) covers setup, the properties it sends and privacy.
[`examples/analytics-posthog/`](../examples/analytics-posthog/README.md) in the source checkout
creates a dashboard for these events.

**On Vercel**, static and overlay builds can send to PostHog by themselves, with
`--analytics-posthog` or the `analyticsPostHog` option. That needs no Postgres, queue, cron job
or ingestion route, but an event is lost if PostHog stays unreachable past a few retries. The
[Vercel guide](../adapters/vercel/README.md#direct-posthog-delivery---analytics-posthog--analyticsposthog)
has the setup, and [`POSTHOG.md`](./POSTHOG.md#direct-or-durable) compares it with a queue.

The host, the destination and durability are separate choices. Whichever you make,
[count each request once](#record-events): send it to PostHog directly or through a queue,
never both.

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
- **decoded bytes** sums the original HTML and what was served, HTML or Markdown, for
  responses with both sizes. Other delivered responses are listed as `unmeasured`, not
  guessed. These are not bytes on the wire.
- **top reasons** says why pages were served as the original or failed.
- **environment** defaults to `production`. Excluded `test` events are still
  shown as a count.

When the log has [serving metrics](#serving-metrics), the text report adds the lines and
tables below. The JSON report always has the same figures for every row, and also
`byFormat`, `byRegion` and `byScopeFormatRegion` (adapter, result, format and region).

- **formats** counts `html`, `markdown` and `unreported`. An event without a format is
  never assumed to be HTML.
- **latency** is the p50 and p95 of `processingUs` over compact, original and failed
  responses. Events without a time are `unmeasured` and left out. A clock that did
  not advance is `unmeasured` on every built-in adapter, so expect no latency from Cloudflare
  Workers in production. `at 0 us` counts the explicit `0` samples, which come from custom or
  external producers. Many of them can pull the percentiles low.
- **est. compressed** sums the estimated sizes, separately for `br` and `gzip`. Delivered
  responses without an estimate are `unestimated`. Savings are negative when the served
  version is larger.
- **By format** and **By region** split the same figures. Events without a format or region
  are in the row `(unreported)`. The parentheses keep it apart from any real region name.

The percentiles are exact, with no interpolation or sampling. `marque report`, the PostHog
dashboard and the `report-sql` queries of
[`examples/analytics-postgres/maintenance.mjs`](../examples/analytics-postgres/README.md) all
use the definition of ClickHouse's `quantileExact`: with `n` sorted values, the one at
position `floor(p * n)`, counted from 0. The median of an even count is therefore the
upper middle value: `0, 100, 200, 800` gives a p50 of 200 and a p95 of 800. JSON has them
in microseconds (`p50Us`, `p95Us`) and in milliseconds rounded to two decimals. Compare the
microseconds when you need an exact match.

| Exit code | Meaning |
|-----:|---------|
| 0 | Report printed, even if some lines were invalid |
| 4 | Input missing, unreadable or not a regular file |
| 5 | Bad arguments |

## Limits and privacy

- Events hold the page path or alias you configured, a timestamp, byte counts
  and fixed codes. Optional metrics add a processing time and the region code of
  your own host. They never hold a requested URL, query, IP address, header or
  raw `User-Agent`.
- The report is offline and read-only. Lines that are not valid events are
  counted as `invalid` and never printed.
- It reads at most 8 KiB per line, 1,000,000 lines and 256 MiB, and says so when
  it stops early. Beyond 200 pages, 64 regions or 32 reasons per row, the rest are
  grouped as `(other)` and `(other reasons)`. The first ones in the log keep their own row.
