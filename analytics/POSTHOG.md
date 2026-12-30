# Send events to PostHog

`createPostHogSink` sends `marque.response.v1` events directly to a PostHog project from your server or Edge function, along with [`marque.agent_observation.v1`](#marque_agent_observation) and [`marque.action.v1`](#marque_action) when enabled. It uses `fetch` directly (no PostHog SDK or extra dependencies) and is loaded only when imported explicitly as one [analytics destination](./README.md#record-events) among several.

Import it from its own package path, `@komodoinsure/marque/analytics/posthog`. In a source checkout that is
`./analytics/posthog.mjs` from the repository root.

The linked host guides and dashboard examples are in the
[source archive](../README.md#package-and-source-guides).

Use it when you already have a PostHog project. To own the raw events, or to send them
somewhere else too, run [your own collector](./README.md#run-your-own-collector) instead.

## Quick start

```js
import { createAnalyticsCollector } from "@komodoinsure/marque/analytics";
import { createPostHogSink, POSTHOG_HOSTS } from "@komodoinsure/marque/analytics/posthog";

const sink = createPostHogSink({
  host: POSTHOG_HOSTS.us, // or POSTHOG_HOSTS.eu, or your own https: host
  token: () => process.env.MARQUE_POSTHOG_TOKEN, // the project token, usually phc_...
  siteId: "site.example",
  environment: "production",
  onError: ({ reason, status, attempts }) => console.warn("marque posthog", reason, status, attempts),
});

const collector = createAnalyticsCollector({ paths: ["/pricing"], onEvent: sink });
// Per request: collector.startRequest(request, { waitUntil })
```

**Pass `waitUntil`**, or many platforms stop the work once the response is sent. This path is
best effort, like [HTTP delivery](./README.md#reliable-http-delivery): an event is lost if
PostHog stays unreachable for longer than the sink retries.

`host`, `token`, `siteId` and `testRunId` can be functions, which are read for each delivery.
A missing or invalid value then fails that delivery without a request. Fixed values are
checked at once, and `createPostHogSink` throws if they are invalid. The error never quotes
them.

### Direct from Vercel static and overlay builds

On Vercel you do not have to wire the sink yourself. Builds made with `overlay.mjs`,
`buildNativeStaticOutput` or `prebuilt.mjs` can put it in their Edge function. There is no database,
queue, cron job or ingestion route:

```sh
node node_modules/@komodoinsure/marque/adapters/vercel/overlay.mjs --output-dir .vercel/output --paths /pricing/ \
  --analytics-posthog --posthog-site-id site.example --posthog-host us \
  --posthog-token-env POSTHOG_PROJECT_TOKEN --analytics-env production
```

In a build script, pass the same settings as `analyticsPostHog`. The token is read on the deployment,
never by the build. The events are the ones described below, so the same dashboard shows them.
[The Vercel guide](../adapters/vercel/README.md#direct-posthog-delivery---analytics-posthog--analyticsposthog)
has the setup, how Production and Preview are kept apart, and the limits.

### Direct or durable

The quick start and the Vercel option above use **direct delivery**. Once retries run out, the event is
gone. The **durable** setups below store the event first.

| | Direct | Queue or outbox |
|---|---|---|
| You run | Nothing | A Redis, Valkey, SQS or Postgres queue, and a worker or cron job |
| PostHog is down for a minute | The event is lost after the retries, within about 10 seconds by default | The event waits, and is sent later |
| PostHog refuses it, for example a wrong token | Lost, with a reason in your logs | Kept, to fix and replay |
| The host stops the work early | Lost, perhaps without a log line | Lost only if it was not stored yet |
| Can you replay events? | No | Yes, while they are stored |
| [`marque_worker_heartbeat`](#marque_worker_heartbeat) | Never sent, as there is no worker | Sent, if your worker reports it |
| Watch | Runtime error logs for `analytics_posthog_error`, and a live check now and then | The queue's depth, age and dead letters, and that the worker ran |

Start with direct delivery if you can accept a gap in the charts after an outage. Choose a queue or
outbox if you cannot.

**`onError` is your only signal** when you wire the sink yourself: `createPostHogSink` logs nothing on its
own. The generated Vercel functions already log each failure as `analytics_posthog_error`.
[Monitor delivery from outside](../examples/analytics-posthog/README.md#monitor-delivery-from-outside) has
both sets of checks.

#### From an outbox to direct delivery

- **Never send the same visits both ways.** The two paths give one event different UUIDs, so PostHog counts it
  twice. Switch in one deployment. A Vercel build refuses `--analytics-http` with `--analytics-posthog`.
- **Drain before you turn off the worker.** Keep the intake, worker and cron job until no older deployment
  sends to them and the outbox has nothing pending or leased. Replay its dead letters, or decide to give them
  up.
- **Keep the `siteId`,** so that your charts continue.

[Move from a Postgres or Supabase outbox](../adapters/vercel/README.md#move-from-a-postgres-or-supabase-outbox) has
every step, and how to go back.

### From AWS through SQS

The AWS stack can send events from its SQS consumer to PostHog without a separate collector.
The reader waits only for the queue to accept the event. For a new stack, add these parameters
to your usual deployment, substituting your site ID and the ARN of a Secrets Manager secret
containing the plain-text project token.

```text
AnalyticsDurable=true
AnalyticsDestination=posthog
AnalyticsPostHogHost=https://us.i.posthog.com
AnalyticsPostHogSiteId=example.com
AnalyticsPostHogTokenSecretArn=<secret-arn>
```

Use `https://eu.i.posthog.com` for an EU project or your own HTTPS ingestion host for self-hosting. Leave both collector parameters empty.
SQS retries failed records, keeping each event's PostHog UUID. Monitor the dead-letter queue.
The consumer sends no worker heartbeat, so build the dashboard with `--no-worker-health`.
Check a test event in the intended project before rollout and after every token change.
An [intake acknowledgement](#what-this-cannot-tell-you) can remove a record from SQS even when it never appears in that project.

For an existing stack, [drain before switching destinations](../adapters/aws/README.md#switch-destinations).
Queued events go to whichever destination is configured when they are read. See the
[AWS setup guide](../adapters/aws/README.md#deliver-to-posthog) for deployment and rollback.

### With a durable queue

To survive a PostHog outage, queue the events and use this sink in the worker, where
[QUEUE.md](./QUEUE.md) uses `createHttpSink`:

```js
const worker = createQueueWorker({ queue, sink });
```

Set `maxRetries: 0` when a queue is behind the sink. The queue already retries, on a longer
schedule and without holding a lease open. Its stored `Idempotency-Key` gives the event the
same PostHog `uuid` every time.

### With a Postgres outbox and a scheduled function

A serverless site can keep its queue in Postgres and empty it from a cron job.
`@komodoinsure/marque/analytics/postgres` has the table, the queue driver and a forwarder that ends by itself.
You bring the client, here [`pg`](https://node-postgres.com). Run the SQL from
`createPostgresSchemaSql()` once, as the owner.

The site stores each event:

```js
import pg from "pg";
import { createAnalyticsCollector } from "@komodoinsure/marque/analytics";
import { createPostgresQueue } from "@komodoinsure/marque/analytics/postgres";
import { createQueueSink } from "@komodoinsure/marque/analytics/queue";

const client = new pg.Pool({ connectionString: process.env.MARQUE_POSTGRES_URL });
const queue = createPostgresQueue({ client, environment: "production" });
const collector = createAnalyticsCollector({ paths: ["/pricing"], onEvent: createQueueSink({ queue }) });
```

The cron job, with its own `client`, forwards what is due and reports a
[heartbeat](#worker-heartbeat):

```js
import { createPostgresForwarder, createPostgresQueue } from "@komodoinsure/marque/analytics/postgres";
import { createPostHogSink, POSTHOG_HOSTS } from "@komodoinsure/marque/analytics/posthog";

const sink = createPostHogSink({
  host: POSTHOG_HOSTS.us,
  token: () => process.env.MARQUE_POSTHOG_TOKEN,
  siteId: "site.example",
  environment: "production",
  maxRetries: 0,     // the table keeps the retry schedule
  maxTotalMs: 5_000, // at most the forwarder's sinkMaxTotalMs, 5000 by default
});
const queue = createPostgresQueue({ client, consumer: "cron", environment: "production" });

export async function forwardEvents() {
  let lastErrorReason = null;
  const forwarder = createPostgresForwarder({
    queue, sink, environment: "production", includeInspect: true,
    onError: ({ reason }) => { lastErrorReason = reason; }, // a fixed code
  });
  const run = await forwarder.runOnce();
  const stats = run.queueStats; // null when the counts could not be read

  const beat = await sink.reportWorkerHealth({
    workerId: "cron",
    status: !run.ok || run.deferred > 0 ? "error" : run.failed > 0 || stats?.deadLetterCount > 0 ? "degraded" : "ok",
    outboxPending: stats && stats.pendingCount + stats.leasedCount,
    outboxDeadLetter: stats?.deadLetterCount,
    outboxOldestAgeSeconds: stats && Math.floor((stats.oldestUndeliveredAgeMs ?? 0) / 1000),
    batchAttempted: run.received + run.reclaimed,
    batchDelivered: run.delivered,
    batchRetried: run.retried,
    batchDeferred: run.deferred,
    batchDeadLettered: run.deadLettered,
    batchFailed: run.failed,
    runDurationMs: run.durationMs,
    lastErrorReason,
  }, { lastEmittedAtMs: await loadLastHeartbeat() });
  if (beat.attempts > 0) await saveLastHeartbeat(Date.now());
}
```

`loadLastHeartbeat` and `saveLastHeartbeat` are yours: one number, in a small table of your own.
Without it, each cold start sends a heartbeat. `failed` counts every event that stayed in the
queue, so it includes the retried and deferred ones.

`reportWorkerHealth` does not depend on Postgres. Fill the same fields from any queue or outbox,
and leave out what you do not know.

## What PostHog receives

One `POST <host>/i/v0/e/` per event: `api_key`, `event`, `distinct_id`, `uuid`, `timestamp`
and `properties`. The token travels in the body, as PostHog's capture API expects. The
timestamp is the event's own, however late it is delivered.

### `marque_reader_response`

`distinct_id` is `marque:v1:<site>:<environment>:<assistant>`.

| Property | Value |
|---|---|
| `marque_schema` | `marque.response.v1` |
| `marque_site` | The `siteId` you configured |
| `marque_environment`, `marque_is_test` | `production` or `test`, and the same as a boolean |
| `marque_adapter` | `cloudflare`, `vercel`, `aws`, `static` or `custom` |
| `marque_page` | The enrolled path or alias, never the requested URL |
| `marque_reader` | `ChatGPT-User`, `Claude-User` or `Perplexity-User` |
| `marque_result`, `marque_reason` | `compact`, `original` or `error`, and the fixed reason code |
| `marque_is_compact`, `marque_is_original`, `marque_is_error` | The result as booleans |
| `marque_bytes_measured` | Whether both sizes are known |
| `marque_html_bytes_before` | Decoded UTF-8 bytes of the original HTML. Left out when unmeasured |
| `marque_html_bytes_after` | Decoded UTF-8 bytes of what was served: HTML, or Markdown when `marque_format` is `markdown`. Left out when unmeasured |
| `marque_html_bytes_saved` | Before minus after. Negative when what was served is larger. Left out when unmeasured |
| `marque_test_run_id` | Only on test events, when you set `testRunId` |

Compact share is `compact / (compact + original)`. Count errors separately, and filter on
`marque_environment`. The `html` in the byte properties is their first name, kept so that your
insights go on working. It does not say that HTML was served.

#### With metrics

An event can carry the optional `metrics` extension, `marque.metrics.v1`. It then has these
properties too. Other events, called base v1 here, have **none** of them, and are sent exactly as
before.

| Property | Value |
|---|---|
| `marque_metrics_schema` | `marque.metrics.v1` |
| `marque_format` | `html` or `markdown`. Left out when not reported, as on errors |
| `marque_processing_measured` | Whether the processing time is known |
| `marque_processing_us` | Whole microseconds, `0` included. Left out when unmeasured |
| `marque_region` | The region code from the host's own runtime, such as `us-east-1`. Left out when unknown |
| `marque_compressed_bytes_estimated` | Whether both compressed sizes are known, for one codec |
| `marque_compression` | `br` or `gzip`. Left out without an estimate |
| `marque_compressed_bytes_before`, `marque_compressed_bytes_after` | Estimated compressed sizes of the original HTML and of what was served. Left out without an estimate |
| `marque_compressed_bytes_saved` | Before minus after. Negative when it grew. Left out without an estimate |

**A missing value is never sent as `0`.** The two booleans say whether there is one, so filter on
them, and do not turn a missing property into `0` in your own queries.

- **Three kinds of bytes.** The `marque_html_bytes_*` properties are decoded text. The
  `marque_compressed_bytes_*` ones are a model: both sizes are worked out during the build with
  the same codec. Neither is what crossed the network, which Marque does not see. Your host
  compresses with settings of its own.
- **Processing time is the adapter's own part.** It is not time to first byte, and it leaves out
  sending analytics. Each adapter times its own span, so compare a number only within one
  `marque_adapter`. On AWS and Cloudflare it starts once the origin's whole body has been read, so
  it includes neither the wait for the response headers nor the download.
- **The built-in adapters never report `0`.** Vercel, AWS, Cloudflare and Node static all round a
  positive interval to whole microseconds, at least `1`. When the clock is unavailable, moves
  backwards or does not advance, `marque_processing_us` is left out and
  `marque_processing_measured` is `false`.
- **An explicit `0` from a custom or external producer is still a sample.** The PostHog sink sends
  it and the dashboard counts it, apart from unmeasured events. Many of them can pull quantiles low.
- **Expect no processing time from Cloudflare Workers in production.** Workers stop the clock
  between I/O, and the timed work has none, so it is normally unmeasured.

#### With an agent

A collector with `observeAgents: true` adds an `agent` object, `marque.agent.v1`, and a `format` to each event. A reader
response with one is still the same `marque_reader_response`, with the same `distinct_id`, and gains
these properties. Without `agent` it has **none** of them, and is sent exactly as before.

| Property | Value |
|---|---|
| `marque_agent_schema` | `marque.agent.v1` |
| `marque_agent_family` | The agent's product name from Marque's own closed list, such as `Claude-User` or `GPTBot`. Left out when no agent was identified |
| `marque_agent_kind` | `reader`, `fetcher`, `browser`, `search`, `training` or `unknown` |
| `marque_agent_verification` | `verified`, `claimed` or `unknown` |
| `marque_prefers_markdown` | Whether the request's `Accept` header prefers Markdown to HTML |
| `marque_format` | `html` or `markdown`, as served. Left out when it is not known, as on errors and some originals |

- **`claimed` is only a name.** It comes from headers that anyone can send. `verified` means that your host
  or a signature check confirmed it, which your `getAgentEvidence` or your adapter has to supply.
- **Contradicting signals give `unknown`,** never a best guess. `marque_reader` still says which reader the
  `User-Agent` named.
- **`marque_format` does not need [metrics](#with-metrics) here.** An event that has both says the same in both.
  Without `metrics`, none of the other metrics properties are there.

To tell old and new events apart in HogQL:

```sql
-- Events with metrics
properties.marque_metrics_schema = 'marque.metrics.v1'
-- Base v1 events
properties.marque_metrics_schema IS NULL
-- Events from a collector that observes agents, of either name
properties.marque_agent_schema = 'marque.agent.v1'
-- Only events with a processing time, for a quantile
coalesce(toString(properties.marque_processing_measured), 'false') = 'true'
  AND toInt64OrNull(toString(properties.marque_processing_us)) IS NOT NULL
```

For quantiles use `quantileExact(0.5)(...)`, with that last filter in `WHERE`. HogQL does not have
`quantileExactIf`, `quantileExactLow` or `quantileExactInclusive`. ClickHouse takes the sample at
index `floor(p * n)` of the sorted values, so with an even number of samples p50 is the upper of
the two middle ones, not their average.

#### Upgrade in this order

An older version of Marque's analytics refuses an event with `metrics` as `invalid_event`. The same goes for
`agent`, for `marque.agent_observation.v1` and for `marque.action.v1`. What that costs depends on where it happens:

- **An older HTTP ingress loses the event.** It answers `400`, which is final: the sender does not
  retry, and nothing is dead-lettered.
- **An older worker or forwarder dead-letters it.** The event is still there to replay.

So:

1. Update everything that receives events first: collectors, queue workers and forwarders, the
   PostHog sink in them, **and the HTTP ingress** (`@komodoinsure/marque/analytics/ingress`). They still take base
   v1 events.
2. With a Postgres outbox from an earlier version, run the migration SQL that [QUEUE.md](./QUEUE.md) documents,
   from `createPostgresAgentObservationMigrationSql()`, before you turn on `observeAgents`. The old table cannot store `marque.agent_observation.v1`, and **Marque never migrates
   it by itself**. Metrics alone need no migration, and direct delivery has no table.
   The Postgres outbox cannot store `marque.action.v1`, and no migration changes that. Send [actions](#marque_action)
   directly, or through Redis, Valkey or SQS.
3. Only then turn on metrics, Markdown, `observeAgents` or action events where events are made. Markdown adds `metrics` too.
4. Update the [dashboard](#build-the-dashboard) whenever you like. It shows events with and
   without metrics. It has panels for actions only with `--include-actions`.

**To go back:**

1. Turn metrics, Markdown, `observeAgents` and action events off where events are made, and wait until no older deployment
   serves traffic.
2. Empty the queue or outbox of events with `metrics` or `agent`, observations included, and of action events, while the new workers still run: pending,
   leased **and dead-lettered** ones. Replay the dead letters, or remove those you do not need.
3. Downgrade the ingress first, then the workers, forwarders and the PostHog sink in them. An ingress
   that is still new could otherwise accept an event that the older worker cannot read.

[The table in QUEUE.md](./QUEUE.md#events-with-metrics) has both orders, and how to recover events that
an older worker dead-lettered.

### `marque_agent_observation`

One visit to an enrolled page by anyone but the three named readers: another known agent, such as `OAI-SearchBot`,
`FirecrawlAgent` or `ChatGPT-Agent`, any client that prefers Markdown, or one that names several of these agents at once. Only a collector with `observeAgents: true`
makes them, from `marque.agent_observation.v1` events:

```js
const collector = createAnalyticsCollector({ paths: ["/pricing"], onEvent: sink, observeAgents: true });
```

`distinct_id` is `marque:v1:<site>:<environment>:agent:<family>`, or `...:agent:unknown` when no agent was identified.
The properties are those of [`marque_reader_response`](#marque_reader_response), with three differences:

- `marque_schema` is `marque.agent_observation.v1`.
- There is **no `marque_reader`**. The four [agent properties](#with-an-agent) and `marque_agent_schema` are always there,
  except `marque_agent_family` when no agent was identified.
- `marque_format` does not need `metrics`. It is left out when the format is not known. The other metrics
  properties appear only when the event has `metrics`.

`marque_reason` can also say why an agent got the original: `markdown_unavailable`, `markdown_not_preferred`,
`ambiguous_agent`, `interactive_agent`, `signed_browser_hint`, `navigation_request` or `crawler_not_eligible`.
A client whose names contradict each other has the kind `unknown`, no family and the reason `ambiguous_agent`.

**Reader counts never go up because of this.** Each request gives at most one event. A named reader's visit stays a
`marque_reader_response`, and everything else has the other name, so a query on `marque_reader_response` counts
what it always did. An ordinary browser gives no event at all.

To count every detected visit, take both names, and only the events with an agent:

```sql
-- Detected visits per day
SELECT toStartOfDay(timestamp) AS day, count() AS visits
FROM events
WHERE event IN ('marque_reader_response', 'marque_agent_observation')
  AND properties.marque_site = 'site.example' AND properties.marque_environment = 'production'
  AND properties.marque_agent_schema = 'marque.agent.v1'
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY day ORDER BY day ASC LIMIT 1000
```

Reader responses from before `observeAgents` have no `marque_agent_schema`, so they are not in that number.

[The dashboard README](../examples/analytics-posthog/README.md#query-agent-visits-yourself) has queries for
verification and for the format that was asked for and served.

### `marque_action`

One step of an action that you [configured](../README.md#optional-configured-actions), from a `marque.action.v1`
event. It has its own opt-in: a collector never makes these, and turning them on changes neither of the other two events.

Marque only shows an action, so `exposure` is the one stage it can report. Your site runs the endpoint, and records
the rest itself:

```js
import { createActionEvent } from "@komodoinsure/marque/analytics";

await sink(createActionEvent({
  environment: "production", adapter: "custom", page: "/pricing",
  action: "check_stock", // an alias you choose, never the endpoint
  stage: "outcome", outcome: "success",
}), { waitUntil });
```

`distinct_id` is `marque:v1:<site>:<environment>:action:<stage>`. The event has `marque_schema` (`marque.action.v1`),
`marque_site`, `marque_environment`, `marque_is_test`, `marque_adapter`, `marque_page` and `marque_test_run_id` as
above, plus:

| Property | Value |
|---|---|
| `marque_action` | Your alias: up to 64 lowercase letters, digits, `_` and `-`, starting with a letter |
| `marque_action_stage` | `exposure`, `invocation`, `outcome` or `conversion` |
| `marque_reader` | `ChatGPT-User`, `Claude-User` or `Perplexity-User`. Left out when the event names none |
| `marque_format` | `html` or `markdown`, only on an `exposure` |
| `marque_action_outcome` | `success`, `unavailable`, `invalid` or `error`, only on an `outcome` |

It has no other properties: nothing about results, bytes, agents or metrics. What an event does not have is left out,
never sent as `null`.

- **Four independent counts.** Nothing joins two stages, or a stage to a person. Each stage has a `distinct_id` of its
  own that all its events share, so PostHog funnels and unique user counts over them mean nothing.
  A difference between two stages is not a conversion rate, and does not show that an exposure led to anything.
- **Apart from reader totals.** An action event is never a `marque_reader_response`, so it does not change reader
  totals or compact share. It can have a `marque_reader`, so **always filter on the event name**, not on that property alone.
- **Keep private data out of what you choose.** The sink refuses an endpoint or URL as an alias, but it cannot tell
  that an alias, page alias or `idempotencyKey` is made from an order or a customer. Leave `idempotencyKey` out for a random one.
- **Dashboard panels are opt-in.** The [dashboard command](#build-the-dashboard) adds four with `--include-actions`:
  exposures by alias and format, invocations, outcomes by result, and conversions. Each is the total of one stage.

To count them yourself:

```sql
-- Action events by stage
SELECT properties.marque_action AS action, properties.marque_action_stage AS stage,
  coalesce(nullIf(toString(properties.marque_action_outcome), ''), '(none)') AS outcome, count() AS events
FROM events
WHERE event = 'marque_action'
  AND properties.marque_site = 'site.example' AND properties.marque_environment = 'production'
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY action, stage, outcome ORDER BY action ASC, stage ASC, outcome ASC LIMIT 1000
```

### `marque_worker_heartbeat`

`distinct_id` is `marque:v1:<site>:<environment>:worker:<workerId>`. It has `marque_schema`
(`marque.worker_health.v1`), `marque_site`, `marque_environment`, `marque_is_test` and
`marque_test_run_id` as above, plus:

| Property | Value |
|---|---|
| `marque_worker_id` | `default`, or your `workerId` of up to 40 characters |
| `marque_worker_status` | `ok`, `degraded` or `error`, as you judge it |
| `marque_outbox_pending`, `marque_outbox_dead_letter`, `marque_outbox_oldest_age_seconds` | Left out when unknown |
| `marque_batch_attempted`, `marque_batch_delivered`, `marque_batch_retried`, `marque_batch_deferred`, `marque_batch_dead_lettered`, `marque_batch_failed` | What the last run did, `0` by default |
| `marque_run_duration_ms` | Left out when unknown |
| `marque_last_error_reason` | A fixed code such as `auth_failed`, never error text |

### Map events yourself

To send events through a client of your own, use the same mapping. All three functions are
**async**, because deriving a UUID can need `crypto.subtle`. They resolve to `null` for invalid
input:

```js
import { derivePostHogEventUuid, toPostHogEvent, toPostHogWorkerHealthEvent } from "@komodoinsure/marque/analytics/posthog";

await toPostHogEvent(event, { siteId: "site.example", idempotencyKey }); // everything but api_key
await toPostHogWorkerHealthEvent(snapshot, { idempotencyKey }); // snapshot from createWorkerHealthSnapshot()
await derivePostHogEventUuid(idempotencyKey);
```

### Build the dashboard

[`examples/analytics-posthog/`](../examples/analytics-posthog/README.md) in the source checkout
creates a dashboard for these events with the `hog` CLI, in a way you can repeat for each
project. It updates a dashboard from an earlier version in place. For direct delivery, add
`--no-worker-health` to leave out the one panel that needs heartbeats. With `observeAgents` on, add
`--include-agent-observations` for four panels about every detected agent. A Vercel site that sends directly and
observes agents uses both, and gets 15 insights:

```sh
node examples/analytics-posthog/provision-dashboard.mjs --site site.example \
  --no-worker-health --include-agent-observations --apply --project-id <PROJECT_ID>
```

If you send [action events](#marque_action), also add `--include-actions` for four more.

## Privacy and your product metrics

- **No person is created.** Every event has `$process_person_profile: false`, and its
  `distinct_id` names a site and an assistant, agent, action stage or worker, not a visitor. Every visit by the same
  agent shares it. Leave these events out of insights that count unique users.
- **No `$pageview`.** The four event names, `marque_reader_response`, `marque_agent_observation`, `marque_action` and
  `marque_worker_heartbeat`, are Marque's own, so page views, sessions and web
  analytics do not change.
- **No location.** `$geoip_disable: true` is always set. `$lib` is `marque`.
- **No request data.** No visitor IP, URL, query, header or raw `User-Agent` is sent. The agent properties
  hold only words from fixed lists and one boolean. An unknown client is `unknown`, without a name. An action is
  only your alias, without its endpoint, parameters or answer. PostHog
  still sees the address your server connects from and may store it as `$ip`. Turn on its
  setting to discard client IP data if you do not want that.
- **Project tokens only.** A project token can only write events. A personal API key (`phx_`)
  can read and change your account, so the sink refuses it.

## Several sites and test traffic

**Sites.** `siteId` is an ID you choose: up to 128 lowercase letters, digits, `.`, `_` and `-`.
A worker that serves several sites lists them, and names one per call:

```js
const sink = createPostHogSink({ host, token, allowedSiteIds: ["site.example", "docs.site.example"] });
await sink(event, { idempotencyKey, siteId: row.site_id });
```

The queue envelope has no site, so store it beside the envelope, and wrap the sink for the
deliverer: `(event, options) => sink(event, { ...options, siteId: row.site_id })`. A site that
is not listed fails as `site_id_mismatch` without a request.

**Environments.** Set `environment` to `"production"` or `"test"`, and the sink refuses events
of the other one as `environment_mismatch`. There are two ways to keep test events apart:

- **A separate PostHog project** with its own token is safer. No filter can be forgotten.
- **One project** is simpler, but every insight must filter on `marque_environment`.

`testRunId`, up to 64 characters, tags test events so that you can find one run. It can never
reach production: a sink with `environment: "production"` refuses the option, and a production
event sent while it is set fails as `invalid_test_run_id`.

## What counts as delivered

A login page or a proxy also answers `200`, so the status is not enough. An event is delivered
only when a `200` has a JSON body with `status` `"Ok"`, or `1` from older self-hosted versions,
and its events are not over quota. The last column is what [`@komodoinsure/marque/analytics/queue`](./QUEUE.md#what-happens-to-each-event)
does with the item:

| Response | `reason` | Queue action |
|---|---|---|
| `200` that confirms the event | `ack` | `ack` |
| `200` with `quota_limited` for events | `quota_limited` | `defer` |
| Any other `200`, or a body over 16 KiB | `unconfirmed_ack` | `defer` |
| Any other `1xx` or `2xx` | `unconfirmed_status` | `defer` |
| `3xx` | `redirect_not_allowed` | `defer` |
| `401`, `403`, or `400` with type `authentication_error` | `auth_failed` | `defer` |
| `400`, `409`, `413`, `415` | `client_error` | `dead_letter` |
| Any other `4xx`, such as `404` | `client_error` | `defer` |
| `408`, `429` | `timeout`, `rate_limited` | `retry` |
| `500`, `502`, `503`, `504` | `server_error` | `retry` |
| Any other `5xx` | `permanent_server_error` | `defer` |
| No complete answer | `timeout`, `network_error`, `aborted`, `budget_exhausted` | `retry` |
| `Retry-After` longer than the time left | `retry_after_exceeds_budget` | `retry` |

These fail before any request:

| `reason` | Queue action |
|---|---|
| `invalid_event` | `dead_letter` |
| `missing_host`, `invalid_host`, `missing_token`, `invalid_token` | `defer` |
| `missing_site_id`, `invalid_site_id`, `site_id_mismatch` | `defer` |
| `environment_mismatch`, `invalid_test_run_id`, `idempotency_key_unavailable` | `defer` |

Only `retry` failures are retried inside the sink. The limits are those of the
[HTTP sink](./README.md#retries-and-limits), with the same defaults. `timeoutMs` includes
reading the response body. Pass `signal` per call to cancel.

**Duplicates.** The `uuid` comes from the `Idempotency-Key`: the key itself when it is a UUID,
otherwise its UUIDv5. Every retry repeats it. PostHog removes repeats by `uuid` in the
background, not on arrival, so a query soon after a retry can count an event twice.

A key that is not a UUID needs `crypto.subtle`. On a runtime without it, such an event fails as
`idempotency_key_unavailable`. Keys that Marque generates are UUIDs and never need it.

**Diagnostics** are the HTTP sink's, plus `eventUuid`. They hold only fixed codes, numbers, the
key and the UUID.

## Worker heartbeat

For a queue worker or forwarder. Direct delivery sends none.

`sink.reportWorkerHealth(snapshot, options)` sends one `marque_worker_heartbeat`. Call it after
every run: it sends far fewer than you report.

| Snapshot | At most every | Option |
|---|---|---|
| Anything waiting, done, dead-lettered or wrong | 5 minutes | `healthMinIntervalMs` |
| Healthy and idle | 15 minutes | `healthIdleIntervalMs`, at least `healthMinIntervalMs` |

Healthy and idle means `status: "ok"`, nothing pending or dead-lettered, every batch count `0`
and no `lastErrorReason`. A heartbeat that is not due resolves to `outcome: "skipped"` with
reason `health_rate_limited`, sends nothing and calls no hook. A failed attempt also starts the
interval.

- **Serverless workers** forget the last time between runs. Store it, and pass it as
  `lastEmittedAtMs` in epoch milliseconds, as in
  [the outbox example](#with-a-postgres-outbox-and-a-scheduled-function). The later of the
  stored and the remembered time counts, so a time in the future silences the heartbeat until
  then.
- **Errors wait their turn too.** A worker that turns from `ok` to `error` can take 5 minutes to
  say so. Use `onError` for anything faster.
- **Strict input.** `createWorkerHealthSnapshot(input)` returns `null` for a negative count, an
  unknown status or raw error text, and `reportWorkerHealth` then fails as `invalid_event`.

## What this cannot tell you

- **A `200` is receipt, not storage.** PostHog confirms that its edge took the event. Processing
  comes later, and a well-formed token for the wrong or a deleted project can still get a `200`.
  After setup, look for the event in PostHog itself.
- **Silence is not health.** A heartbeat cannot report that the worker stopped, that cron never
  ran or that PostHog is unreachable. **Pair it with a monitor outside this path**: a check that
  cron ran, and an alert on the outbox's age and dead letters. With direct delivery there is no
  heartbeat at all: alert on your runtime error logs instead.
- **The assistant is a hint.** It comes from the `User-Agent`, which anyone can send. So does an agent, unless
  `marque_agent_verification` is `verified`.
- **An agent that hides is not seen.** One that sends a browser's headers gives no event.
- **CDN cache hits are invisible.** Requests that never reach the adapter are not counted.
- **Bytes are not wire bytes.** They are decoded sizes of the original HTML and of the HTML or
  Markdown served. The compressed sizes are estimates from the build.
