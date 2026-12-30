# Durable analytics queue

`@komodoinsure/marque/analytics/queue` buffers accepted analytics events (`marque.response.v1`, `marque.agent_observation.v1`, and `marque.action.v1`) in a queue you run until your collector confirms delivery. Collector outages won't drop queued events up to your queue's capacity and retention limits. Queueing is opt-in, and queue failures never affect served responses. (The [Postgres outbox](#events-for-configured-actions) does not accept `marque.action.v1`.)

Events can still be lost:

- **before the queue accepts them**: the producer times out, the queue is down or full, an
  Edge host cuts `waitUntil` short, or the first HTTP hop fails;
- **inside the queue**, if it loses data within the limits of its own
  [persistence, replication and hardware](#operate-it).

| Import | What it is |
|---|---|
| `@komodoinsure/marque/analytics/queue` | The envelope, producer, delivery helper and polling worker. Web APIs only |
| `@komodoinsure/marque/analytics/redis` | A driver for Redis 6.2+ and Valkey. You pass in the client |
| `@komodoinsure/marque/analytics/aws` | Drivers for SQS and SNS, and a Lambda handler for SQS batches |
| `@komodoinsure/marque/analytics/postgres` | A Postgres outbox and a forwarder for cron jobs. You pass in the client. No `marque.action.v1` |
| `@komodoinsure/marque/analytics/ingress` | An authenticated HTTP endpoint that stores events. Web and Node handlers |

The worker delivers through a sink: `createHttpSink` for your own collector, or the opt-in
`createPostHogSink` from `@komodoinsure/marque/analytics/posthog` ([`POSTHOG.md`](./POSTHOG.md)).

To run it without writing code, use the ingress and worker in
[`examples/analytics-queue/`](../examples/analytics-queue/). The
[source archive](../README.md#package-and-source-guides) includes these examples
and the adapter templates linked below.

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

### Events with metrics

`event` can be a `marque.response.v1` event with the 10 base fields above, or with those plus the
optional [`metrics`](./README.md#serving-metrics) object. Both kinds are still
`marque.queue.v1` items, fit in the same 4096 bytes and can share one queue. Retries, dead
letters and replays keep `metrics` unchanged.

**Postgres needs no migration.** The table's `schema_version` stays `marque.response.v1`, and
the whole event, `metrics` included, is in the existing `canonical_event` column.

**Versions of Marque from before `metrics` refuse such an event.** An older ingress answers
`400`, which `createHttpSink` does not retry, so the event is lost. An older worker, or a
newer one in front of an older collector, dead-letters it with `poison` set. So the order
matters:

| | Order |
|---|---|
| **Turn metrics on** | 1. Upgrade the collector. 2. Upgrade every worker, forwarder and Lambda consumer, with its sink. 3. Upgrade the ingress. 4. Turn on metrics or Markdown at the sites |
| **Roll back** | 1. Turn both off at the sites, and wait until no older deployment serves traffic. 2. Let the queue drain, including pending, leased and waiting items. 3. Drain the dead letters that have `metrics` too: replay or remove them **before** you downgrade a worker. 4. Downgrade the ingress, then the workers. 5. Stop a self-hosted collector, archive its files, then downgrade it |

Markdown is in the table because it adds `metrics` too, for the `format`.

**Archive the collector's files before you downgrade it.** Stop the self-hosted collector
([`examples/analytics-collector/`](../examples/analytics-collector/README.md)) and move
`journal.jsonl` and `events.jsonl` away together. A collector from before `metrics` stops with
`corrupt_journal` on files that contain such events. The archive also takes the remembered keys
with it, so empty the queue and the dead letters first, or a redelivery counts twice.

If an older worker already dead-lettered such events, the stored items are intact. Upgrade the
worker, then enqueue each stored `body` again, or in Postgres call `replayDeadLetters()` with
`includePoison: true`. `poison` normally means that a replay fails again. It does not here,
because the item was fine and the reader was too old.

### Events with agents

With [`observeAgents`](./README.md#observe-agents) on, a site sends two more kinds of event:

- `marque.response.v1` with `agent` and `format`, for the three readers;
- `marque.agent_observation.v1`, for every other agent.

Both travel in the same `marque.queue.v1` envelope, within the same 4096 bytes, and can share a
queue with the events above:

```json
{"schema":"marque.queue.v1","idempotencyKey":"0f7c2a86-3b7e-4d0a-8a55-5d1f0f6f9b21","enqueuedAt":"2026-12-01T09:00:00Z","event":{"schema":"marque.agent_observation.v1","ts":"2026-12-01T09:00:00Z","environment":"production","adapter":"custom","page":"/pricing","agent":{"schema":"marque.agent.v1","family":"FirecrawlAgent","kind":"fetcher","verification":"claimed","prefersMarkdown":true},"result":"compact","reason":"optimized","format":"markdown","htmlBytesBefore":6412,"htmlBytesAfter":2345}}
```

- **The producer, the ingress and the worker each check the whole event,** `agent` included: only
  known fields and values, and an agent that does not contradict the `reader`. The ingress answers
  anything else with `400` and a fixed code.
- **The ingress's own limits apply to both kinds:** `allowedEnvironments`, `allowedAdapters` and
  `allowedPages`.
- **The agent is part of the event.** The same key with another `agent`, `format` or schema is a
  `409`. Another order of the JSON keys is a duplicate.

**Redis, Valkey, SQS and SNS need no change:** they store the envelope as text. **Postgres** stores
readers' events with `agent` as it is, but needs
[a migration](#let-a-table-take-agent-observations) for `marque.agent_observation.v1`.

As with `metrics`, older versions refuse both kinds, so the order matters:

| | Order |
|---|---|
| **Turn agents on** | 1. Upgrade the collector. Start the reference collector with `--observe-agents`. 2. Upgrade every worker, forwarder and Lambda consumer, with its sink. 3. Run the Postgres migration, if you have that table. 4. Upgrade the ingress. 5. Turn on `observeAgents` at the sites |
| **Roll back** | 1. Turn it off at the sites, and wait until no older deployment serves traffic. 2. Let the queue drain, including pending, leased and waiting items. 3. Replay or remove the dead letters that have an `agent`. 4. Downgrade the ingress, then the workers. 5. Stop a self-hosted collector, archive its files, then downgrade it. The Postgres table can stay migrated |

If a step was missed:

| What happened | Result | Fix |
|---|---|---|
| The ingress is too old | `400`. The event is lost | Upgrade it |
| The worker or collector is too old, or the reference collector runs without `--observe-agents` | Dead-lettered with `poison` set | Fix it, then replay as described under [Events with metrics](#events-with-metrics) |
| The Postgres table was not migrated | Each observation fails as `queue_rejected`, which is a `503` from the ingress. Readers' events are stored as usual | Run the migration. Until then, observations are lost once the site's few retries are used up |

### Events for configured actions

A site that publishes events for its [configured actions](../README.md#optional-configured-actions),
with `createActionPublisher` from `@komodoinsure/marque/analytics`, sends `marque.action.v1`: one small, flat event
for each `exposure`, `invocation`, `outcome` or `conversion`. It names the action by the alias you
chose, never by its endpoint.

It travels in the same `marque.queue.v1` envelope, well within the same 4096 bytes. **Redis, Valkey,
SQS and SNS need no change,** and one queue can hold all three schemas:

```json
{"schema":"marque.queue.v1","idempotencyKey":"9d3e6b1f-52c7-4f0e-b8a4-7c21d5e0a963","enqueuedAt":"2026-12-01T09:00:00Z","event":{"schema":"marque.action.v1","ts":"2026-12-01T09:00:00Z","environment":"production","adapter":"custom","page":"/pricing","action":"check_availability","stage":"outcome","reader":"Claude-User","format":null,"outcome":"success"}}
```

- **The producer, the ingress and the worker each check the whole event.** The ingress answers
  anything outside the contract with `400` and a fixed code. A malformed item already in the queue is
  dead-lettered without a request.
- **The ingress's own limits apply:** `allowedEnvironments`, `allowedAdapters` and `allowedPages`. An
  event outside them is a `403`. There is no list of allowed actions, so filter by `action` in the
  collector if you need one.
- **The same key with any other field or schema is a `409`.** Another order of the JSON keys is a
  duplicate. Retries, dead letters and replays keep the key and the event.

**Postgres does not store `marque.action.v1`.** The table and its reports are made for responses and
observations, and no migration changes that. `@komodoinsure/marque/analytics/postgres` refuses the event before it
sends anything to the database:

| Where | What you see |
|---|---|
| `commit()` | `{ status: "failed", reason: "unsupported_event", retryable: false }` |
| `enqueue()`, also through `createQueueSink` | `queue_rejected`, not retryable |
| An ingress in front of it | `503`, with `storageReason: "unsupported_event"` in its log. `createHttpSink` retries a few times, then the event is lost |

Give action events a sink of their own instead: Redis or Valkey, SQS or SNS, or directly
`createHttpSink` to your own collector or `createPostHogSink`. The other two schemas can stay in
Postgres.

**The reference collector stores them with `--include-actions`.**
[`collector.mjs`](../examples/analytics-collector/README.md#configured-actions) then keeps them in
`actions.jsonl`, apart from `events.jsonl`. Without that option it answers `400`, also with
`--observe-agents`, and a worker in front of it dead-letters them with `poison` set.

Older versions refuse these events too, so the order matters:

| | Order |
|---|---|
| **Turn action events on** | 1. Upgrade the collector, and make sure it takes `marque.action.v1`. 2. Upgrade every worker and Lambda consumer, with its sink. 3. Upgrade the ingress, with a store other than Postgres. 4. Turn on action events at the sites |
| **Roll back** | 1. Turn them off at the sites, and wait until no older deployment serves traffic. 2. Let the queue drain, including pending, leased and waiting items. 3. Replay or remove the dead letters that hold a `marque.action.v1` event. 4. Downgrade the ingress, then the workers, then the collector |

An ingress that is too old answers `400`, and the event is lost. Behind a worker or collector that is
too old, the event is dead-lettered with `poison` set: upgrade, then replay as described under
[Events with metrics](#events-with-metrics).

## Producer

```js
import { createAnalyticsCollector } from "@komodoinsure/marque/analytics";
import { createQueueSink } from "@komodoinsure/marque/analytics/queue";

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
import { createHttpSink } from "@komodoinsure/marque/analytics/http";
import { createQueueWorker } from "@komodoinsure/marque/analytics/queue";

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

**Work that the worker itself cut short is not a failure.** A delivery that ended as `aborted`,
such as during `stop()`, is never dead-lettered for it and needs no backoff. If the driver has
[`release()`](#write-your-own-driver), as Postgres does, handing back an aborted delivery or an
event that was never started also takes its claim off `deliveryCount`. The event that got the
`defer` answer was attempted, so its claim still counts.

## Push consumers

`createQueueDeliverer` delivers messages that something else received for you. A message
is `{ id, body, deliveryCount }`:

```js
import { createQueueDeliverer } from "@komodoinsure/marque/analytics/queue";

const deliverer = createQueueDeliverer({ sink });
const { acknowledgedIds, failedIds, results } = await deliverer.deliverBatch(messages, { concurrency: 4 });
```

Remove only `acknowledgedIds`. Everything else, including dead letters you gave it no
`onDeadLetter` hook for, is in `failedIds` and must stay in the queue.

### AWS SQS and SNS

`createSqsBatchHandler` wraps this for Lambda and reports partial batch failures:

```js
import { createSqsBatchHandler } from "@komodoinsure/marque/analytics/aws";

export const handler = createSqsBatchHandler({ sink }); // returns { batchItemFailures: [...] }
```

- **Turn on `ReportBatchItemFailures`** in the event source mapping. Without it SQS deletes
  the failed records too.
- **Set a redrive policy.** SQS counts the deliveries and moves items to its own
  dead-letter queue, so the handler has no `maxDeliveries`.
- **Send with `createSqsQueue({ queueUrl })` or `createSnsQueue({ topicArn })`**, which are
  drivers for `createQueueSink`.

Marque's [AWS template](../adapters/aws/template.yaml) sets up all of this with
`AnalyticsDurable=true`. The consumer sends events to your HTTPS collector by default.
Set [`AnalyticsDestination=posthog`](./POSTHOG.md#from-aws-through-sqs) to send them to
PostHog without a collector. The
[AWS durable analytics guide](../adapters/aws/README.md#durable-analytics-with-sqs-and-optional-sns)
has the steps.

## Redis and Valkey

```js
import { createClient } from "redis"; // node-redis 5 or later, your own dependency
import { createRedisQueue } from "@komodoinsure/marque/analytics/redis";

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
| `poison` | `1`: the item itself was refused. Replaying it unchanged fails again, unless [an older version](#events-with-metrics) or a collector [without `--observe-agents`](#events-with-agents) or [without support for actions](#events-for-configured-actions) refused it |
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

## Postgres outbox and authenticated ingress

For a site that already has Postgres 10 or later, or that runs only serverless functions. One
table is both the event log and the queue:

```
site → createHttpSink → HTTPS → ingress → Postgres → forwarder (cron) → sink
```

A site on Node can skip the ingress and use the queue as the driver for
[`createQueueSink`](#producer).

[`examples/analytics-postgres/`](../examples/analytics-postgres/README.md) in the source checkout
has the SQL, both functions and the operator commands ready to adapt.

### Create the table

```js
import { createPostgresGrantsSql, createPostgresSchemaSql } from "@komodoinsure/marque/analytics/postgres";

console.log(createPostgresSchemaSql()); // run once, as the owner
console.log(createPostgresGrantsSql()); // then this, once both roles exist
```

- **The schema is private.** It is `marque_analytics` by default, and `public` is refused,
  because hosted APIs can expose it.
- **Use two roles**, by default `marque_analytics_ingress` and `marque_analytics_worker`. The
  ingress role can add events but not read them back. The worker role can deliver them but not
  add or delete any.

#### Let a table take agent observations

By default the table holds `marque.response.v1` events only, and refuses any other. That is on
purpose: a query that counts its rows counts reader visits. It can take agent observations too, but
never [`marque.action.v1`](#events-for-configured-actions).

**For a new table,** ask for both schemas:

```js
console.log(createPostgresSchemaSql({ includeAgentObservations: true }));
```

This does not change a table that already exists. **For one that does,** print the migration, review
it, and run it yourself as the table's owner:

```js
import { createPostgresAgentObservationMigrationSql } from "@komodoinsure/marque/analytics/postgres";

console.log(createPostgresAgentObservationMigrationSql()); // { schema, table } if you renamed them
```

**Nothing in Marque runs this SQL.** The function only returns text, and no driver, ingress, worker or
forwarder changes your table. Try it on a copy first.

- **What it changes:** `reader` may be `NULL`, and one constraint, `marque_event_schema_fields`,
  replaces the two on `schema_version` and `reader`. It keeps the rows, the grants, the indexes and
  every constraint of your own.
- **All or nothing.** It is one statement, and safe to repeat. If the table is not as Marque made
  it, such as with an edited constraint, it stops with an error and changes nothing.
- **It locks the table** while it checks the existing rows, so ingestion waits. Pick a quiet moment
  for a large table.
- **Upgrade the workers first.** An older one would dead-letter the observations it leases.

Then exclude observations wherever you count readers in SQL yourself:
`WHERE schema_version = 'marque.response.v1'`. In an observation's row `reader` is `NULL`, and the
agent is only in `canonical_event`.

### Receive events

```js
import pg from "pg"; // your own dependency
import { createAnalyticsIngressHandler } from "@komodoinsure/marque/analytics/ingress";
import { createPostgresQueue } from "@komodoinsure/marque/analytics/postgres";

const client = new pg.Pool({ connectionString: process.env.MARQUE_POSTGRES_INGRESS_URL });
client.on("error", () => console.warn("marque queue: Postgres connection failed")); // without this, Node exits

export const POST = createAnalyticsIngressHandler({
  store: createPostgresQueue({ client, environment: "production" }),
  token: () => process.env.MARQUE_ANALYTICS_TOKEN, // the site's token
  allowedEnvironments: ["production"],
  allowedAdapters: ["vercel"],
  allowedPages: ["/pricing"],
});
```

This one takes a Web `Request`. `createNodeIngressHandler` takes the same options and returns a
`(req, res)` handler for Node, Express and Vercel Node functions. Mount it before any body parser.

- **It fails closed.** The token is checked first, and only the environments, adapters and exact
  pages you list are stored.
- **It answers only after the commit:** `201` for a new event and `200` for a repeat, both with the
  `Idempotency-Key` that `createHttpSink` needs as its ACK. The same key with a different event is a
  `409`. If Postgres does not confirm in time it is a `503`, which
  `createHttpSink` retries.

### Forward them from a cron job

```js
import { createHttpSink } from "@komodoinsure/marque/analytics/http";
import { createPostgresForwarder, createPostgresQueue } from "@komodoinsure/marque/analytics/postgres";

const queue = createPostgresQueue({ client, consumer: "cron", environment: "production" }); // a client with the worker role
const sink = createHttpSink({
  url: () => process.env.MARQUE_COLLECTOR_URL,
  token: () => process.env.MARQUE_COLLECTOR_TOKEN,
  maxRetries: 0,     // the table keeps the retry schedule
  maxTotalMs: 5_000, // at most the forwarder's sinkMaxTotalMs, 5000 by default
});
const forwarder = createPostgresForwarder({ queue, sink, environment: "production" });

const summary = await forwarder.runOnce();
```

`createPostgresForwarder` wraps `createQueueWorker` in runs that end by themselves, after 5
batches of 25 events or 20 seconds by default. Overlapping runs are safe. It works the same with
`createPostHogSink`, also with `maxRetries: 0`:
[`POSTHOG.md`](./POSTHOG.md#with-a-postgres-outbox-and-a-scheduled-function) has a full example
with a heartbeat, and [`examples/analytics-posthog/`](../examples/analytics-posthog/README.md)
creates a dashboard that shows it.

It gives up on a temporary failure after 20 deliveries, with waits from 1 minute up to 1 hour:
roughly 14 hours. Change `maxDeliveries` and `maxRetryDelayMs` as in
[Size the retry horizon](#size-the-retry-horizon).

### The queue's functions

| Function | What it does |
|---|---|
| `commit`, `enqueue` | Store one event, for the ingress and for `createQueueSink` |
| `receive`, `claimPending` | Lease new events, and those due for a retry or whose lease ended. Need `consumer` |
| `ack`, `nack`, `release`, `deadLetter` | Settle a leased event. A stale lease fails as `queue_lease_lost`. `release` makes an unstarted or locally aborted one pending again and takes its claim off `delivery_count` |
| `inspect()` | Counts by state and the age of the oldest undelivered event, for alerts |
| `replayDeadLetters()` | Queue dead letters again. Those refused for their content need `includePoison: true` |
| `pruneDelivered({ before })` | Delete old delivered events. Run it as the table's owner or a [maintenance role](#prune-with-a-maintenance-role): neither role above can delete |

- **Set `environment`.** The queue then refuses events of the other environment and never touches
  their rows. The forwarder requires it.
- **Delivered rows stay until you prune them.** Their keys keep rejecting repeats, so keep rows for
  longer than any retry can take.
- **Nothing limits the table by default.** `maxPending` refuses new events while that many wait. The
  ingress role then also needs `SELECT (delivery_state, environment)`, which the grants leave out.
- **A worker that runs all the time** can use this queue with `createQueueWorker`. `receive` never
  waits for new events, so raise `emptyPollDelayMs`.

#### Prune with a maintenance role

A dedicated role for `pruneDelivered` is optional. It needs `USAGE` on the schema, and `SELECT`,
`DELETE` and `UPDATE (updated_at)` on the table. The `UPDATE` is there because `pruneDelivered`
locks the rows it picks with `FOR UPDATE SKIP LOCKED`, which Postgres allows only with `UPDATE` on
at least one column. `createPostgresGrantsSql` does not create this role. The end of
[`roles.sql`](../examples/analytics-postgres/roles.sql) has the statements.

## Edge hosts and Vercel `--analytics-http`

An Edge function usually cannot open a Redis connection. Point its HTTP sink at
[`ingress.mjs`](../examples/analytics-queue/ingress.mjs) instead of at the collector:

```
Edge function → HTTPS → ingress.mjs → Redis or Valkey → worker.mjs → HTTPS → collector
             token A                                              token B
```

The site needs no code change, only a new `MARQUE_ANALYTICS_URL` and
`MARQUE_ANALYTICS_TOKEN`.

The [Postgres ingress](#postgres-outbox-and-authenticated-ingress) can take the place of `ingress.mjs`
and Redis, except for [action events](#events-for-configured-actions). The same rules apply:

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
| `release(message, { delayMs, reason, action, signal })` | optional | `{ ok: true }` once an unstarted or locally aborted message is pending again, with its claim taken off `deliveryCount`. Without it, messages left unstarted after a `defer` go to `nack`, and other unstarted ones stay leased until the lease ends. Both count as deliveries |
| `deadLetter(message, info, { signal })` | optional | `{ ok: true, acked: true }` once moved. Without it, dead letters stay in the queue |
| `claimPending({ maxMessages, minIdleMs, signal })` | optional | messages whose lease ended or whose retry is due |
| `init({ signal })` | optional | anything but `{ ok: false }` |

- **Store `body` unchanged.** It is the envelope as text.
- **Never answer `{ ok: true }` early.** The worker and the producer trust it.
- **Fail with a fixed reason** from `QUEUE_PRODUCER_REASONS`, as `reason` or as the `code`
  of a thrown error. Error text is never read or logged.
- **Count deliveries** in `deliveryCount`, from 1, and refuse to settle a message whose
  lease has moved on.
