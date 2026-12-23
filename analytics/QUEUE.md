# Durable analytics queue

Buffers **accepted** `marque.response.v1` events in a queue you run until your collector
confirms them. A collector outage then does not drop them, up to the queue's capacity and
retention limits. It is opt-in, and a failing queue never changes a served response.

Events can still be lost:

- **before the queue accepts them**: the producer times out, the queue is down or full, an
  Edge host cuts `waitUntil` short, or the first HTTP hop fails;
- **inside the queue**, if it loses data within the limits of its own
  [persistence, replication and hardware](#operate-it).

| Import | What it is |
|---|---|
| `marque/analytics/queue` | The envelope, producer, delivery helper and polling worker. Web APIs only |
| `marque/analytics/redis` | A driver for Redis 6.2+ and Valkey. You pass in the client |
| `marque/analytics/aws` | Drivers for SQS and SNS, and a Lambda handler for SQS batches |

To run it without writing code, use the ingress and worker in
[`examples/analytics-queue/`](../examples/analytics-queue/) in the source checkout.

## How delivery works

```
site → createQueueSink → queue → worker → createHttpSink → your collector
                           └→ dead-letter queue
```

1. The producer wraps each event in an envelope, once, with a random
   `Idempotency-Key`.
2. **Durability starts when the queue accepts the envelope.** Before that, an event
   can be lost.
3. The worker POSTs the event with the stored key, and removes it from the queue only
   after the collector's ACK.

Delivery is **at least once**. If a worker dies between the collector's ACK and the
removal, the event is sent again with the same key, and the
[collector drops the repeat](#collector-deduplication).

### The envelope

A queue item is the JSON text of exactly these four fields, at most 4096 bytes:

```json
{"schema":"marque.queue.v1","idempotencyKey":"5b0c4c52-6a0e-4c0e-9c61-0d8f7f1f2a11","enqueuedAt":"2026-12-01T09:00:00Z","event":{"schema":"marque.response.v1","ts":"2026-12-01T09:00:00Z","environment":"production","adapter":"custom","page":"/pricing","reader":"Claude-User","result":"compact","reason":"optimized","htmlBytesBefore":6412,"htmlBytesAfter":2345}}
```

It never holds the collector's URL, a token, a header, an IP address or a raw
`User-Agent`. An item with any other field is refused, so do not add your own.

## Producer

```js
import { createAnalyticsCollector } from "marque/analytics";
import { createQueueSink } from "marque/analytics/queue";

const collector = createAnalyticsCollector({
  paths: ["/pricing"],
  onEvent: createQueueSink({
    queue, // a driver, see below
    onError: ({ reason, attempts }) => console.warn("marque queue", reason, attempts),
  }),
});
// Per request: collector.startRequest(request, { waitUntil })
```

- **Pass `waitUntil`**, or the platform may stop the enqueue once the response is sent.
  AWS Lambda has none: collect the promises in your handler and await them before you
  return, as Marque's AWS adapter does for SQS and SNS.
- **Only an exact `{ ok: true }` from the driver counts as stored.** `undefined`, a
  truthy value or a bare message ID fails as `queue_unconfirmed_ack`.
- **The sink never throws or rejects.** It resolves to a frozen diagnostic with fixed
  codes. When the queue is down, the event is lost, `onError` runs and the page is served
  as usual.

| Option | Default | Limits |
|---|---:|---|
| `timeoutMs` | 2000 | one attempt |
| `maxRetries` | 0 | attempts after the first |
| `maxTotalMs` | 5000 | all attempts and waits together |

An attempt that timed out may still have been stored. A retry then stores a second item
with the same key, which the collector drops.

## What happens to each event

The worker and the Lambda handler sort every delivery into one of four actions:

| Action | When | What happens |
|---|---|---|
| `ack` | `200`, `201` or `204` with the matching `Idempotency-Key` | Removed from the queue |
| `retry` | `network_error`, `timeout`, `rate_limited`, `server_error`, `retry_after_exceeds_budget`, `budget_exhausted` | Redelivered later, dead-lettered at `maxDeliveries` |
| `defer` | The setup is wrong: a bad URL or token, `auth_failed`, a redirect, `unconfirmed_ack`, `unconfirmed_status`, or another refusal such as `404` | Stays in the queue. Fix the setup and it is delivered |
| `dead_letter` | The item is bad: unreadable, `invalid_event`, or refused with `400`, `409`, `413` or `415` | Moved to the dead-letter queue with `poison` set |

**Nothing is dropped silently.** An item leaves the queue only after the driver confirms
its ACK or its dead letter. If the dead letter cannot be stored, the item stays where it
is.

## Polling worker

```js
import { createHttpSink } from "marque/analytics/http";
import { createQueueWorker } from "marque/analytics/queue";

const worker = createQueueWorker({
  queue, // a driver with its own connection and consumer name
  sink: createHttpSink({
    url: () => process.env.MARQUE_ANALYTICS_URL,
    token: () => process.env.MARQUE_ANALYTICS_TOKEN,
  }),
  onError: ({ operation, action, reason, status }) => console.warn("marque worker", operation ?? action, reason, status),
});

process.once("SIGTERM", () => worker.stop({ timeoutMs: 15_000 }));
await worker.start(); // resolves once stopped
```

- **`stop()`** takes no more items and waits for those in flight. It resolves to
  `{ ok: false }` if it gave up on some after `timeoutMs`: they stay in the queue. Call it
  again with a shorter `timeoutMs` to give up sooner.
- **`start()` during a `stop()`** returns a new promise. That run begins once the old one
  has finished, so two never overlap.
- **`drainOnce()`** delivers one batch, for cron.
- **`stats()`** returns counters.

### Leases

A worker holds an item for `claimIdleMs`, 30 seconds by default. After that another
worker may claim it, because the first may have crashed.

- **Keep `claimIdleMs` well above the HTTP sink's `maxTotalMs`** (10 seconds by default).
  Otherwise workers take over each other's healthy deliveries.
- **A stalled worker cannot undo another's work.** With the Redis driver, each ACK, retry
  and dead letter checks the consumer name and the delivery count in the same atomic
  script that makes the change. A stale one fails as `queue_lease_lost`, even between two
  workers that share a consumer name. Give each its own name anyway, so that you can tell
  them apart.

### Retries

Each item has its own schedule: `defaultRetryDelayMs`, doubled for each delivery up to
`maxRetryDelayMs`. A failing item waits its turn without blocking new ones, and nothing
polls in a tight loop. When the collector defers a whole batch, the worker pauses for
`deferDelayMs`. The Redis and Valkey driver times each delay by the server's own idle time
for the item (`XPENDING`), not by the workers' clocks, so clock skew between workers neither
triggers a retry early nor stalls one that is due.

**The collector's `Retry-After` can only lengthen a wait.** It is respected up to
`maxRetryDelayMs` when it is longer than the queue's own backoff. A shorter one, a `0` or a
date in the past never drops the wait below that backoff, so it cannot burn the retry
budget in a tight loop.

### Size the retry horizon

The library and the ready-made worker have different defaults:

| | `maxDeliveries` | `defaultRetryDelayMs` | `maxRetryDelayMs` | Gives up after |
|---|---:|---:|---:|---|
| `createQueueWorker`, `createQueueDeliverer` | 5 | 1000 | 60000 | 15 seconds of waits |
| [`worker.mjs`](../examples/analytics-queue/worker.mjs), the command | 106 | 1000 | 900000 | roughly a day |

**The library's defaults ride out a blip, not an outage.** Five deliveries with waits of 1,
2, 4 and 8 seconds dead-letter an event within about 20 seconds when a collector refuses
connections, or about a minute if it hangs. Accepted events stay in the dead-letter stream
(unless it is full or disabled), ready to [replay](#dead-letters). In your own code, raise
the limits for longer outages or set `maxDeliveries: null`:

| Strategy | Settings | What you need |
|---|---|---|
| Finite horizon, then dead letters | Raise `maxDeliveries` and `maxRetryDelayMs` | An alert on dead letters, and a replay |
| Retry until it works | `maxDeliveries: null` | `maxLen`, `noeviction`, and alerts on queue depth and `onError` |

With `defaultRetryDelayMs` at 1000, roughly:

| Collector down for | `maxRetryDelayMs` | `maxDeliveries` |
|---|---:|---:|
| 1 hour | 300000 (5 minutes) | 21 |
| 24 hours, the default of `worker.mjs` | 900000 (15 minutes) | 106 |
| 3 days | 900000 (15 minutes) | 298 |

**This is exponential backoff under normal conditions, not a time guarantee.**
`Retry-After`, lease reclaims, deferrals and collector timeouts can make the elapsed time
shorter or longer.

`maxDeliveries: null` still dead-letters bad items at once. It only stops counting
temporary failures, so the queue grows until the collector is back, and at `maxLen` it
refuses new events. `maxRetryDelayMs` is also the longest that a waiting event can take to
go out after the collector recovers.

**Every claim counts as a delivery**, also after a `defer` or an expired lease. An event
that waited through a long configuration problem can therefore be dead-lettered on its
first temporary failure. From there you can replay it.

## Push consumers

`createQueueDeliverer` delivers messages that something else received for you. A message
is `{ id, body, deliveryCount }`:

```js
import { createQueueDeliverer } from "marque/analytics/queue";

const deliverer = createQueueDeliverer({ sink });
const { acknowledgedIds, failedIds, results } = await deliverer.deliverBatch(messages, { concurrency: 4 });
```

Remove only `acknowledgedIds`. Everything else, including dead letters you gave it no
`onDeadLetter` hook for, is in `failedIds` and must stay in the queue.

### AWS SQS and SNS

`createSqsBatchHandler` wraps this for Lambda and reports partial batch failures:

```js
import { createSqsBatchHandler } from "marque/analytics/aws";

export const handler = createSqsBatchHandler({ sink }); // returns { batchItemFailures: [...] }
```

- **Turn on `ReportBatchItemFailures`** in the event source mapping. Without it SQS deletes
  the failed records too.
- **Set a redrive policy.** SQS counts the deliveries and moves items to its own
  dead-letter queue, so the handler has no `maxDeliveries`.
- **Send with `createSqsQueue({ queueUrl })` or `createSnsQueue({ topicArn })`**, which are
  drivers for `createQueueSink`.

Marque's [AWS template](../adapters/aws/template.yaml) sets up all of this with
`AnalyticsDurable=true`. The
[AWS durable analytics guide](../adapters/aws/README.md#durable-analytics-with-sqs-and-optional-sns)
has the steps.

## Redis and Valkey

```js
import { createClient } from "redis"; // node-redis 5 or later, your own dependency
import { createRedisQueue } from "marque/analytics/redis";

const client = createClient({ url: process.env.MARQUE_QUEUE_REDIS_URL, disableOfflineQueue: true });
client.on("error", () => console.warn("marque queue: Redis connection failed")); // without this, Node exits
await client.connect();

const queue = createRedisQueue({
  client,
  consumer: "worker-1", // only to receive
});
```

`client` is a connected node-redis client, either standalone, Cluster (`createCluster`) or
Sentinel, or an ioredis client. Commands go to primaries only. For anything else pass
`sendCommand: (args, { signal }) => reply`, where `args` is an array of strings. The user
needs permission to run `EVAL`. On Redis Cluster, `stream` must hold a
[hash tag](#operate-it).

| Option | Default | Notes |
|---|---|---|
| `stream`, `group` | `marque:analytics:events`, `marque-analytics-workers` | |
| `consumer` | none | Required to receive. One name per running worker |
| `deadLetterStream` | `<stream>:dlq` | `null` or `false` turns dead letters off. Such items then stay pending |
| `maxLen` | 100000, or `null` when `deleteOnAck` is `false` | At this length new events fail as `queue_overloaded` |
| `deadLetterMaxLen` | 10000 | At this length dead letters are refused, and their items stay pending |
| `deleteOnAck` | `true` | Delete finished entries |

- **Nothing is trimmed.** `MAXLEN` on `XADD` would silently evict events that were already
  confirmed, so a full stream refuses the next one instead. The check and the write are
  one atomic script.
- **Give the worker its own connection.** Its reads block.
- **`REDIS_QUEUE_DEFAULTS` leaves out names that depend on others**, such as
  `deadLetterStream`. You can spread it and change `stream`, and dead letters go to the new
  `<stream>:dlq`. It does include `maxLen`, so also pass `maxLen: null` with
  `deleteOnAck: false`.
- **`await queue.inspect()`** returns `streamLength`, `pendingCount` and
  `deadLetterLength`, for alerts. With `deleteOnAck`, `streamLength` is everything that is
  not delivered yet.

### Dead letters

A dead letter holds the original item in `body`, plus:

| Field | Meaning |
|---|---|
| `reason`, `status`, `deliveryCount` | Why and when it was given up |
| `poison` | `1`: the item itself was refused. Replaying it unchanged fails again |
| `exhausted` | `1`: a temporary failure reached `maxDeliveries`. Safe to replay |
| `truncated` | `1`: the body was over 16 KiB and is incomplete. Never replay it |
| `idempotencyKey` | The stored key, empty when the item was unreadable |
| `originalStream`, `originalId`, `deadLetteredAt` | Where it came from, and when it moved |

To replay one, enqueue the stored `body` unchanged, which keeps its key. Delete the dead
letter **only after** the enqueue returned `{ ok: true }`. The example has
[commands for both](../examples/analytics-queue/README.md#dead-letters).

## Operate it

**Use a separate Redis or Valkey for the queue.** A cache of compact pages is disposable
and should evict. A queue must not. Sharing one evicting store loses confirmed events.
A different database number on the same server is not enough: the memory limit and the
eviction policy belong to the whole server.

```
# queue server
maxmemory 512mb
maxmemory-policy noeviction
appendonly yes
appendfsync everysec
```

- **Persistence.** `appendonly yes` with `appendfsync everysec` does **not** guarantee zero
  loss: an abrupt crash or power loss can take up to about the last second of confirmed
  events. `appendfsync always` closes that window at a higher write latency. Neither helps
  if the disk fails, and replication is asynchronous, so a failover can still lose recent
  events. Without `appendonly` a restart can lose the whole queue.
- **Disk.** Leave room for the append-only file to be rewritten, about twice its size.
  Redis refuses writes when it cannot persist, and events then fail to enqueue.
- **Fail fast.** Set `disableOfflineQueue: true` in node-redis, or `enableOfflineQueue:
  false` in ioredis. Otherwise the client holds events in memory while Redis is down, and a
  crash loses them.
- **Alert on** the producer's `onError`, `503`s from the ingress, `streamLength`,
  `deadLetterLength`, and the worker's `onError`.
- **More than one consumer group.** `deleteOnAck: true` is for a single group: it deletes
  the entry for everyone. With `deleteOnAck: false` finished entries stay, `maxLen`
  defaults to `null` in that driver, and you must trim the stream yourself, only behind
  what every group has finished. Set `maxLen: null` on the producer as well, or finished
  entries fill the stream until it refuses new events.
- **Redis Cluster.** You **must** put an explicit hash tag in `stream`, such as
  `{marque}:events`. The stream, its retry schedule (`<stream>:retry:<group>`) and its
  dead-letter stream (`<stream>:dlq`) then share one hash slot, which the scripts need.
  **The default name, `marque:analytics:events`, has no hash tag, and the mistake shows up
  late:** `enqueue` succeeds, then `claimPending`, `ack`, `nack` and `deadLetter` fail with
  `queue_misconfigured` (`CROSSSLOT`). Set the tagged name on both producers and workers
  before you produce anything.

### Collector deduplication

The collector must remember each `Idempotency-Key` for as long as an event can still
arrive: the longest time in the queue **plus** the longest time you leave a dead letter
before replaying it. A key forgotten sooner lets a repeat count twice. The
[reference collector](../examples/analytics-collector/README.md) remembers keys until you
archive its files, so empty the queue and the dead letters first.

## Edge hosts and Vercel `--analytics-http`

An Edge function usually cannot open a Redis connection. Point its HTTP sink at
[`ingress.mjs`](../examples/analytics-queue/ingress.mjs) instead of at the collector:

```
Edge function → HTTPS → ingress.mjs → Redis or Valkey → worker.mjs → HTTPS → collector
             token A                                              token B
```

The site needs no code change, only a new `MARQUE_ANALYTICS_URL` and
`MARQUE_ANALYTICS_TOKEN`.

- **Use two tokens.** The site's token can only add events to the queue. Only the worker
  has the collector's.
- **The first hop is not durable.** The ingress answers `201` with the `Idempotency-Key`
  only once the queue has the event. Until then the event exists only in the Edge
  function, which retries for a few seconds inside `waitUntil`. If the ingress is
  unreachable for longer, the event is lost. Run it close to the site and keep it up.

## Write your own driver

A driver is an object with these functions. `message` is what `receive` returned.

| Function | Needed for | Resolves to |
|---|---|---|
| `enqueue({ envelope, body, idempotencyKey }, { signal, timeoutMs })` | producing | `{ ok: true, messageId? }` once stored, else `{ ok: false, reason?, retryable? }` |
| `receive({ maxMessages, waitTimeMs, signal })` | the worker | an array of `{ id, body, deliveryCount }` plus anything you need to settle it |
| `ack(message, { signal })` | the worker | `{ ok: true }` once removed |
| `nack(message, { delayMs, signal })` | optional | `{ ok: true }` once a retry is scheduled. Without it the whole worker waits |
| `deadLetter(message, info, { signal })` | optional | `{ ok: true, acked: true }` once moved. Without it, dead letters stay in the queue |
| `claimPending({ maxMessages, minIdleMs, signal })` | optional | messages whose lease ended or whose retry is due |
| `init({ signal })` | optional | anything but `{ ok: false }` |

- **Store `body` unchanged.** It is the envelope as text.
- **Never answer `{ ok: true }` early.** The worker and the producer trust it.
- **Fail with a fixed reason** from `QUEUE_PRODUCER_REASONS`, as `reason` or as the `code`
  of a thrown error. Error text is never read or logged.
- **Count deliveries** in `deliveryCount`, from 1, and refuse to settle a message whose
  lease has moved on.
