# Durable analytics queue on Redis or Valkey

Two small programs that buffer accepted `marque.response.v1` events, up to the stream's
capacity, while your collector is down:

- **`ingress.mjs`** takes events over HTTP and stores them in a stream. You need it when the
  site cannot reach Redis, as on Vercel Edge.
- **`worker.mjs`** delivers the stored events to your collector.

[`analytics/QUEUE.md`](../../analytics/QUEUE.md) explains the delivery rules and the
library behind them. Other kinds of events need [a different way in](#other-events).

## Before you start

- Node 22 or newer, and a checkout of this repository.
- Redis 6.2 or later, or Valkey 7 or later, **only for this queue**. A cache may evict
  data, a queue must not.
- [node-redis](https://www.npmjs.com/package/redis) 5 or later. Marque does not install it.
  From your own code you can pass a connected client instead.

The steps below keep all state outside the checkout, so that no token can be committed.
In a POSIX shell, from the repository root:

```sh
QUEUE_DIR="${HOME}/.local/state/marque-queue"
mkdir -p "$QUEUE_DIR" && chmod 700 "$QUEUE_DIR"

# The Redis client
npm install --prefix "$QUEUE_DIR" redis@6

# Two random tokens, mode 0600. Running this again keeps the existing ones.
for name in ingress collector; do
  [ -e "$QUEUE_DIR/$name.token" ] || node -e '
    const token = require("node:crypto").randomBytes(32).toString("base64url");
    require("node:fs").writeFileSync(process.argv[1], token + "\n", { flag: "wx", mode: 0o600 });
  ' "$QUEUE_DIR/$name.token"
done

# A Redis that never evicts and persists via AOF. The default appendfsync everysec can still
# lose up to ~1s on an abrupt crash: use --appendfsync always for a per-write fsync
redis-server --bind 127.0.0.1 --port 6380 --dir "$QUEUE_DIR" \
  --appendonly yes --maxmemory 256mb --maxmemory-policy noeviction
```

## A. From an Edge function, such as Vercel `--analytics-http`

```
Edge function → ingress.mjs → Redis → worker.mjs → collector.mjs → marque report
           token A                            token B
```

Run each in its own terminal, from the repository root:

```sh
# 1. The collector, with token B
QUEUE_DIR="${HOME}/.local/state/marque-queue"
node examples/analytics-collector/collector.mjs \
  --data-dir "$QUEUE_DIR/collector" --token-file "$QUEUE_DIR/collector.token"
```

```sh
# 2. The worker, also with token B
QUEUE_DIR="${HOME}/.local/state/marque-queue"
export MARQUE_NODE_REDIS_MODULE="$QUEUE_DIR/node_modules/redis"
export MARQUE_QUEUE_REDIS_URL="redis://127.0.0.1:6380"
node examples/analytics-queue/worker.mjs --token-file "$QUEUE_DIR/collector.token" \
  --collector-url http://127.0.0.1:8787/v1/events --allow-loopback-http
```

```sh
# 3. The ingress, with token A
QUEUE_DIR="${HOME}/.local/state/marque-queue"
export MARQUE_NODE_REDIS_MODULE="$QUEUE_DIR/node_modules/redis"
export MARQUE_QUEUE_REDIS_URL="redis://127.0.0.1:6380"
node examples/analytics-queue/ingress.mjs --token-file "$QUEUE_DIR/ingress.token"
```

Send a test event through all of it, then read the report:

```sh
QUEUE_DIR="${HOME}/.local/state/marque-queue"
printf 'Authorization: Bearer %s' "$(cat "$QUEUE_DIR/ingress.token")" |
  curl -i http://127.0.0.1:8788/v1/events -H @- \
    -H 'Content-Type: application/json' -H "Idempotency-Key: test-$(date +%s)" \
    -d '{"schema":"marque.response.v1","ts":"2026-12-01T09:00:00Z","environment":"test","adapter":"custom","page":"/pricing","reader":"Claude-User","result":"compact","reason":"optimized","htmlBytesBefore":6412,"htmlBytesAfter":2345}'

node cli/check.mjs report "$QUEUE_DIR/collector/events.jsonl" --environment all
```

Then connect the site:

1. **Put TLS in front of the ingress.** It speaks plain HTTP on `127.0.0.1`, and the site's
   sink requires `https:`. The collector's
   [Caddy example](../analytics-collector/README.md#put-tls-in-front) works with port 8788.
2. **Set the site's variables.** `MARQUE_ANALYTICS_URL` is your ingress, such as
   `https://ingress.example.com/v1/events`, and `MARQUE_ANALYTICS_TOKEN` is **token A**.
   The worker reads the same two names, but for the collector and **token B**. Never use one
   token for both: whoever has the site's token could then write to your collector directly.
3. **Use an `https:` collector URL** in the worker if the collector is on another host.

**Durability starts when the ingress answers `201`.** Until then the event exists only in
the Edge function, which retries for a few seconds. An event is lost if the ingress or
Redis is down for longer.

## B. From a Node server

A server that can reach Redis needs no ingress. Install `marque` and `redis` in your
project, and add the event to the queue directly:

```js
import { createClient } from "redis";
import { createAnalyticsCollector } from "@komodoinsure/marque/analytics";
import { createQueueSink } from "@komodoinsure/marque/analytics/queue";
import { createRedisQueue } from "@komodoinsure/marque/analytics/redis";

const client = createClient({ url: process.env.MARQUE_QUEUE_REDIS_URL, disableOfflineQueue: true });
client.on("error", () => console.warn("marque queue: Redis connection failed")); // without this, Node exits
await client.connect();

export const collector = createAnalyticsCollector({
  paths: ["/pricing"],
  onEvent: createQueueSink({
    queue: createRedisQueue({ client }),
    onError: ({ reason }) => console.warn("marque queue", reason),
  }),
});
```

Use it as in [Your own handler](../../analytics/README.md#your-own-handler). Then run the
collector and the worker from steps 1 and 2 above.

## Options

Secrets have no option of their own, because other users can see command lines. For the
same reason, pass a Redis URL that holds a password in the environment.

Both programs:

| Option | Environment | Default |
|---|---|---|
| `--redis-url <url>` | `MARQUE_QUEUE_REDIS_URL` | this or a socket is required |
| `--redis-socket <path>` | `MARQUE_QUEUE_REDIS_SOCKET` | |
| | `MARQUE_NODE_REDIS_MODULE` | `redis`: where node-redis is |
| `--stream <name>` | | `marque:analytics:events` |
| `--group <name>` | | `marque-analytics-workers` |

`rediss:` uses TLS. Use it for a Redis on another host.

### `ingress.mjs`

| Option | Environment | Default |
|---|---|---|
| `--token-file <path>` | `MARQUE_INGRESS_TOKEN` (the token itself) | one is required |
| `--max-len <n\|none>` | | `100000`: answer `503` at this stream length |
| `--host <host>`, `--port <port>` | | `127.0.0.1`, `8788` |
| `--path <path>` | | `/v1/events` |
| `--enqueue-timeout-ms <n>` | | `2000`: keep it below the sender's 3 seconds |
| `--max-body-bytes <n>` | | `4096` |

It answers like the [collector](../analytics-collector/README.md#http-contract), except that
it does not look for duplicates: a repeated event is stored again and answered `201`, and
the collector drops it later. `GET /healthz` shows that the process answers, not that Redis
does.

### `worker.mjs`

| Option | Environment | Default |
|---|---|---|
| `--collector-url <url>` | `MARQUE_ANALYTICS_URL` | required |
| `--token-file <path>` | `MARQUE_ANALYTICS_TOKEN` (the token itself) | one is required |
| `--allow-loopback-http` | | off |
| `--http-max-total-ms <n>` | | `10000`: longest one delivery may take |
| `--consumer <name>` | | `<hostname>-<process ID>` |
| `--dlq-stream <name\|none>` | | `<stream>:dlq` |
| `--dlq-max-len <n\|none>` | | `10000` |
| `--max-len <n\|none>` | | no effect here: the limit applies when an event is added |
| `--keep-on-ack` | | off: finished events are deleted |
| `--batch-size <n>`, `--concurrency <n>` | | `10`, `1` |
| `--wait-time-ms <n>` | | `1000` |
| `--claim-idle-ms <n>` | | `30000`: at least twice `--http-max-total-ms` |
| `--claim-interval-ms <n>` | | `5000` |
| `--max-deliveries <n\|unlimited>` | | `106`: roughly a day, see [below](#plan-for-collector-outages) |
| `--retry-delay-ms <n>`, `--max-retry-delay-ms <n>` | | `1000`, `900000` |
| `--shutdown-timeout-ms <n>` | | `15000` |
| `--once` | | off: deliver one batch, then exit, for cron or a smoke check |

Run several workers for more throughput or for redundancy. Each needs its own `--consumer`,
which the default gives them.

### Stopping, exit codes and logs

`SIGINT` and `SIGTERM` stop new work, finish what is in progress, and then close the Redis
connection. Give the worker more time than `--shutdown-timeout-ms` before you kill it:
Docker waits only 10 seconds by default. An event that was abandoned stays in the queue.

Exit codes: `0` ok, `4` error, `5` usage. The worker also exits `4` when it abandoned
deliveries at shutdown, or when `--once` could not read the queue. With `--once`, an event
that the collector refused is not an error: look at the printed counts.

Problems go to stderr as JSON lines with fixed codes and numbers. They never hold a token,
URL, key, event or error text. If Redis cannot be reached at startup, both programs exit
with `4`, so run them under a supervisor. A connection lost later is reopened.

## Plan for collector outages

**By default the worker makes 106 deliveries, then dead-letters the event.** The waits start
at 1 second and double up to 15 minutes, which adds up to roughly a day. This is
exponential backoff under normal conditions, **not a time guarantee**: `Retry-After`, lease
reclaims, deferrals and collector timeouts can make it shorter or longer.

Choose another horizon with the same two options. Like every start of the worker, these need
`MARQUE_ANALYTICS_URL`, `MARQUE_ANALYTICS_TOKEN` (or `--token-file`) and
`MARQUE_QUEUE_REDIS_URL`, and `MARQUE_NODE_REDIS_MODULE` if node-redis is installed outside
the checkout's `node_modules`:

```sh
# Give up within about a minute
node examples/analytics-queue/worker.mjs --max-deliveries 5 --max-retry-delay-ms 60000

# Keep trying until the collector is back, at least every 5 minutes
node examples/analytics-queue/worker.mjs --max-deliveries unlimited --max-retry-delay-ms 300000
```

`--max-retry-delay-ms` is also the longest that a waiting event can take to go out after the
collector recovers.

With `unlimited` the stream is your buffer. Keep `--max-len` on the ingress, sized for the
longest outage you want to survive, keep `noeviction`, and alert on the stream's length and
on `queue_overloaded`. Bad events (`400`, `409`, `413`, `415`) are still dead-lettered at
once.

These are the defaults of this command only. `createQueueWorker` and `createQueueDeliverer`
in `@komodoinsure/marque/analytics/queue` default to 5 deliveries and a cap of 60000 ms, so raise them, or
set `maxDeliveries: null`, in your own code.
[More horizons](../../analytics/QUEUE.md#size-the-retry-horizon).

## Turn on metrics safely

Events may carry the optional `metrics` object of `marque.metrics.v1`. The ingress, the
stream, the worker, retries and dead letters keep it unchanged, and events with and without
it can share one stream. Older versions of these programs refuse such events: the ingress
answers `400`, and the worker, or an older collector's `400`, sends them to the dead letters
marked `poison`, which the [replay script](#dead-letters) refuses.

- **Upgrade from the back**: the collector, then every worker, then the ingress. Only then
  turn `metrics` on at the sites.
- **Roll back from the front**: turn `metrics` off at the sites, wait until the stream and
  its pending events are [empty](#watch-it), and replay or drop dead letters that hold
  `metrics`. Only then roll back the ingress and the workers. For the collector, see
  [its own notes](../analytics-collector/README.md#turning-metrics-on).

## Other events

The two programs do not take the same events:

| | `marque.response.v1` | `marque.agent_observation.v1` | `marque.action.v1` |
|---|---|---|---|
| `ingress.mjs` | Yes | `400` | `400` |
| The stream and `worker.mjs` | Yes | Yes | Yes |
| The [reference collector](../analytics-collector/README.md) | Yes | With `--observe-agents` | With `--include-actions` |

- **`worker.mjs` forwards any valid `marque.queue.v1` envelope**, whichever of these events it holds.
- **`ingress.mjs` takes `marque.response.v1` only.** It is the reference collector's server without
  its `observeAgents` option, and has no option for other events. A `400` is final, so the sender
  does not try again.

**To queue action events**, put them in the stream another way: from a server with
[`createQueueSink` and `createRedisQueue`](#b-from-a-node-server), or over HTTP with an ingress of
your own built on [`@komodoinsure/marque/analytics/ingress`](../../analytics/ingress.mjs), with a `store` that adds
to the queue.

**Then point the worker at a collector that takes them.** Start the reference collector with
[`--include-actions`](../analytics-collector/README.md#configured-actions). Without it, the collector
answers `400`, and the worker dead-letters the event at once as `poison`.

## Watch it

```sh
redis-cli -p 6380 XLEN marque:analytics:events        # not delivered yet
redis-cli -p 6380 XPENDING marque:analytics:events marque-analytics-workers   # held by a worker or waiting for a retry
redis-cli -p 6380 XLEN marque:analytics:events:dlq    # dead letters
```

Alert on all three, on `503`s from the ingress, and on the JSON lines of both programs. If
Redis has a password, set `REDISCLI_AUTH` instead of using `-a`.

## Dead letters

**1. Look before you replay.** This changes nothing:

```sh
redis-cli -p 6380 XRANGE marque:analytics:events:dlq - + COUNT 20
```

| Field | What to do |
|---|---|
| `exhausted` is `1` | A temporary failure ran out of deliveries. Replay it once the collector is healthy |
| `poison` is `1` | The collector refused the event itself, or it is unreadable. **Do not replay it blindly**: it fails again. Read `reason` and `status` first |
| `truncated` is `1` | The body is incomplete. **Never replay it** |
| `idempotencyKey` | Which event it is. The replay must keep it |

**2. Replay one entry by its ID.** This adds the stored `body` to the stream unchanged, so
that it keeps its `Idempotency-Key`, and deletes the dead letter only after the queue
confirmed it. Replace the ID in the first line:

```sh
DLQ_ID="1764579600000-0"
export MARQUE_NODE_REDIS_MODULE="${HOME}/.local/state/marque-queue/node_modules/redis"
export MARQUE_QUEUE_REDIS_URL="redis://127.0.0.1:6380"
node --input-type=module - "$DLQ_ID" <<'EOF'
import { parseQueueEnvelope } from "./analytics/queue.mjs";
import { createRedisQueue } from "./analytics/redis.mjs";
import { connectRedisClient } from "./examples/analytics-queue/redis-client.mjs";

const stream = "marque:analytics:events";
const id = process.argv[2];
const redis = await connectRedisClient({ url: process.env.MARQUE_QUEUE_REDIS_URL });
try {
  const [entry] = await redis.sendCommand(["XRANGE", `${stream}:dlq`, id, id]);
  const list = entry?.[1] ?? [];
  const fields = Object.fromEntries(Array.from({ length: list.length / 2 }, (_, i) => [list[i * 2], list[i * 2 + 1]]));
  if (!entry) throw new Error("no such dead letter");
  if (fields.poison !== "0" || fields.truncated !== "0") throw new Error("not safe to replay");
  if (!parseQueueEnvelope(fields.body).ok) throw new Error("the body is not a valid envelope");

  const result = await createRedisQueue({ sendCommand: redis.sendCommand, stream }).enqueue({ body: fields.body });
  if (result.ok !== true) throw new Error(`not replayed: ${result.reason}`); // the dead letter is still there
  await redis.sendCommand(["XDEL", `${stream}:dlq`, id]);
  console.log("replayed");
} finally {
  await redis.close();
}
EOF
```

If it stops between the two steps, or says `queue_timeout`, run it again. The event may then
be in the stream twice, with the same key, and the collector counts it once. The collector
must still remember that key: do not archive its files while dead letters are waiting.

To drop an entry for good, `XDEL` it yourself.

## Limits

- **One Redis address.** The commands' own connector (`redis-client.mjs`) takes a single URL
  or socket. From code, pass a connected node-redis Cluster or Sentinel client, or an ioredis
  one, directly to [`createRedisQueue`](../../analytics/QUEUE.md#redis-and-valkey):
  `createRedisQueue({ client, stream: "{marque}:events", ... })`. On a cluster the explicit
  hash tag in `stream` is required, so that the stream, its retry schedule and its dead
  letters share one slot. The default name, `marque:analytics:events`, has none, and that
  shows up late: `enqueue` succeeds, then `claimPending`, `ack`, `nack` and `deadLetter` fail
  with `queue_misconfigured` (`CROSSSLOT`). Set the tagged name on producers and workers
  before you produce anything.
- **Persistence is up to Redis.** With `appendonly yes` and the default `appendfsync
  everysec`, an abrupt crash can lose about a second of confirmed events. `always` closes
  that gap and is slower. A failed disk or an asynchronous failover can still lose data.
- **`--keep-on-ack` needs more setup.** Finished events then stay in the stream until you
  trim it. Start the ingress with `--max-len none`, or they fill it until it refuses new
  ones.
- **Changing `--stream` or `--group`** leaves the old stream behind. Drain it first.
