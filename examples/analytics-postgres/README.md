# Durable analytics on Vercel and Postgres

Two serverless functions that keep every accepted `marque.response.v1` event in a private
Postgres table, and forward it to PostHog or to your own collector. Made for a Vercel site with
Supabase, such as `site.example`, and usable with any Postgres 10 or later.

| File | What it is |
|---|---|
| [`schema.sql`](./schema.sql) | The private schema, table and indexes. Run once, as the owner |
| [`roles.sql`](./roles.sql) | Logins that can do one job each. Run once, as the owner |
| [`ingress-handler.mjs`](./ingress-handler.mjs) | The function that stores events |
| [`forwarder.mjs`](./forwarder.mjs) | The scheduled function that sends them on |
| [`maintenance.mjs`](./maintenance.mjs) | Operator commands: inspect, replay, prune, reports |

## How it works

```
reader visit → Edge function (--analytics-http, in waitUntil)
             → POST /api/marque-events/    ingress-handler.mjs, ingress role
             → Postgres, one row for each event: both the log and the outbox
             → GET /api/marque-forward/    forwarder.mjs, worker role, every few minutes
             → PostHog (createPostHogSink) or an HTTPS collector (createHttpSink)
```

- **The page never waits for this.** The Edge function sends the event after the response, so an
  outage loses events, never pages.
- **Durability starts at the commit.** The ingress answers `201` with the `Idempotency-Key` only
  once the row is committed.
- **The destination is replaceable.** `analytics/postgres.mjs` knows nothing about PostHog. Only
  `createSinkFromEnv()` in the forwarder does.
- **Action events are not stored.** See [Action events](#action-events).

## Set it up

### 1. Keep the admin URL out of the functions

Vercel's Supabase integration adds admin credentials to the project: `POSTGRES_URL`,
`POSTGRES_URL_NON_POOLING`, `POSTGRES_PASSWORD` and more. They can read, change and drop
everything. Vercel stores them as sensitive, so outside its own builds and functions you cannot
read them back.

**Never use them for the ingress or the forwarder.** Both functions refuse a URL whose user is
`postgres`. You do not need them for the setup either: use the Supabase SQL Editor, which already
runs as the owner. A one-off migration task with `POSTGRES_URL_NON_POOLING` also works.

### 2. Create the table and the roles

In the Supabase Dashboard, open the SQL Editor:

1. Run [`schema.sql`](./schema.sql). For test events, also run the SQL that the command at the end of
   that file prints. A separate Supabase project for test is safer still.
2. Copy [`roles.sql`](./roles.sql) and replace each placeholder with its own `openssl rand -hex 32`.
   Run the production part, the test part, or both. A part with a placeholder left stops and changes
   nothing.
3. Delete the snippet that holds the passwords. Never commit the edited copy.
4. Leave `marque_analytics` and `marque_analytics_test` out of the exposed schemas in the Data API
   settings.

Then check the result. Every column must be `false`:

```sql
SELECT
  has_any_column_privilege('marque_analytics_ingress', 'marque_analytics.events', 'UPDATE') AS ingress_updates,
  has_column_privilege('marque_analytics_ingress', 'marque_analytics.events', 'delivery_state', 'INSERT') AS ingress_forges_state,
  has_column_privilege('marque_analytics_ingress', 'marque_analytics.events', 'canonical_event', 'SELECT') AS ingress_reads_events,
  has_any_column_privilege('marque_analytics_worker', 'marque_analytics.events', 'INSERT') AS worker_inserts,
  has_column_privilege('marque_analytics_worker', 'marque_analytics.events', 'canonical_event', 'UPDATE') AS worker_rewrites_events,
  has_table_privilege('marque_analytics_ingress', 'marque_analytics.events', 'DELETE') AS ingress_deletes,
  has_table_privilege('marque_analytics_worker', 'marque_analytics.events', 'DELETE') AS worker_deletes,
  has_schema_privilege('anon', 'marque_analytics', 'USAGE') AS anon_enters,
  has_schema_privilege('authenticated', 'marque_analytics', 'USAGE') AS authenticated_enters;
```

### 3. Build one URL for each role

Take the transaction pooler's host from **Connect** in the dashboard. You cannot derive it from the
region.

```
postgresql://<role>.<project_ref>:<password>@<pooler-host>:6543/postgres?sslmode=verify-full
```

**Always verify the server.** Download the root certificate from the SSL Configuration section of
the Database Settings, and put its PEM text in `MARQUE_PG_CA_CERT`. Never use `sslmode=no-verify` or
`rejectUnauthorized: false`: the connection is then encrypted, but to anyone.

**In your own `pg` code, do not combine `sslmode` in the URL with an `ssl` option.** `pg` lets the URL
win: `sslmode=verify-full` drops your `ssl.ca`, and `sslmode=no-verify` turns the check off. The
functions here therefore ignore the URL's query and always pass
`ssl: { rejectUnauthorized: true, ca }`.

**Port 6543 is a transaction pooler**, which does not support prepared statements. The driver sends
only unnamed statements and keeps no session state.

| Client | Settings |
|---|---|
| `pg` | `max: 1` to `3`, `idleTimeoutMillis: 10000`, `connectionTimeoutMillis: 2000`. The functions use `max: 2` |
| postgres.js | `prepare: false` is **required**, and `max: 1` to `3` |

Pass the pool itself, as `client: pool`. A bound `pool.query` as `query` does not work, because its
third argument is a callback.

### 4. Set the environment variables

Set each one twice in Vercel, **once for Production only and once for Preview only**, with different
values. Mark the secrets as sensitive.

| Variable | Production | Preview |
|---|---|---|
| `MARQUE_ANALYTICS_ENV` | `production` | `test` |
| `MARQUE_ANALYTICS_SCHEMA` (optional) | `marque_analytics` | `marque_analytics_test` |
| `MARQUE_ANALYTICS_PG_INGRESS_URL` | `marque_analytics_ingress` | `marque_analytics_test_ingress` |
| `MARQUE_ANALYTICS_PG_WORKER_URL` | `marque_analytics_worker` | `marque_analytics_test_worker` |
| `MARQUE_PG_CA_CERT` | The database's CA | The database's CA |
| `MARQUE_INGRESS_TOKEN` | A random token | Another one |
| `MARQUE_ANALYTICS_TOKEN` | The same as `MARQUE_INGRESS_TOKEN` | The same as `MARQUE_INGRESS_TOKEN` |
| `MARQUE_ANALYTICS_URL` | The ingress's full `https:` URL | See [Previews](#previews) |
| `MARQUE_ANALYTICS_PAGES` | The enrolled pages, such as `/pricing/,/guides/` | The same |
| `CRON_SECRET` | A random secret, at least 16 characters | Another one |
| `POSTHOG_HOST`, `POSTHOG_PROJECT_TOKEN` | The production project | Preferably a separate project |
| `MARQUE_SITE_ID` | Such as `site.example` | The same |
| `MARQUE_TEST_RUN_ID` (optional) | Leave out | A tag for one test run |

The Edge function sends `MARQUE_ANALYTICS_TOKEN`, and the ingress accepts `MARQUE_INGRESS_TOKEN`.
`CRON_SECRET` must differ from both, and the forwarder refuses to start otherwise.

For your own collector instead of PostHog, set `MARQUE_ANALYTICS_SINK=http`, `MARQUE_COLLECTOR_URL`
and `MARQUE_COLLECTOR_TOKEN`.

To rotate the ingress token, set the new one as `MARQUE_INGRESS_TOKEN` and the old one as
`MARQUE_INGRESS_PREVIOUS_TOKEN`, change `MARQUE_ANALYTICS_TOKEN`, and redeploy. Remove the old token
once older deployments no longer serve traffic.

### 5. Add the functions

In the site's project, install `pg` and the [Marque package](../../release/README.md). Copy
`ingress-handler.mjs` to `api/marque-events.mjs` and `forwarder.mjs` to `api/marque-forward.mjs`.
Change their imports from `../../analytics/<name>.mjs` to `@komodoinsure/marque/analytics/<name>`. Then add to
`vercel.json`:

```json
{
  "crons": [{ "path": "/api/marque-forward/", "schedule": "*/5 * * * *" }],
  "functions": { "api/marque-*.mjs": { "maxDuration": 30 } }
}
```

- **Use the exact URLs.** With `trailingSlash: true` they end in `/`, otherwise they do not. Neither
  Vercel Cron nor the Edge function follows a redirect.
- **Keep `maxDuration` above the run.** A run stops after 20 seconds and then waits up to 5.5 more
  seconds (`shutdownGraceMs`, above `sinkMaxTotalMs` of 5 seconds) for deliveries in flight to finish
  cleanly before canceling them.
- **The Hobby plan runs a cron job once a day at most.** Every 5 minutes needs a paid plan or another
  scheduler that sends the `Authorization: Bearer` header.
- **One run takes up to 125 events**, 5 batches of 25. Every 5 minutes that is 36,000 a day. Raise the
  schedule or `maxBatches` before you reach it.

Build and deploy with [the overlay](../../adapters/vercel/README.md), which keeps your functions and
crons:

```sh
vercel build --prod
node node_modules/@komodoinsure/marque/adapters/vercel/overlay.mjs --output-dir .vercel/output --paths /pricing/ --analytics-http
vercel deploy --prebuilt --prod
```

### Previews

Start here, before production. Build with `--analytics-env test`. If Deployment Protection is on, also
add `--preview-oidc-self-access` and set `MARQUE_ANALYTICS_URL` to the path `/api/marque-events/`.
[Its guide](../../adapters/vercel/README.md#a-collector-in-the-same-protected-preview---preview-oidc-self-access)
explains the limits.

**Vercel Cron runs on production deployments only.** On a preview, call the forwarder yourself, with
the preview's `CRON_SECRET` and whatever your Deployment Protection asks for.

## Serving metrics

An event can carry an optional, closed `metrics` object (`marque.metrics.v1`). It is still a
`marque.response.v1` event:

| Field | Meaning |
|---|---|
| `format` | What was served: `html` or `markdown` |
| `processingUs` | Marque's own time in microseconds, as the adapter measures it |
| `region` | The region that the host's runtime reports |
| `compression`, `compressedBytesBefore`, `compressedBytesAfter` | An estimate made at build time: the original HTML and the version served, both compressed with the same codec, `br` or `gzip`. **Not bytes on the wire** |

A field that was not measured is `null`, never `0`.

**No migration is needed.** `schema.sql` and `roles.sql` are the same as before. The whole event,
`metrics` included, is in `canonical_event`, and `payload_sha256` covers all of it. `schema_version`
stays `marque.response.v1`. Rows with and without `metrics` share the table.

Two columns have a wider meaning than their names, with or without `metrics`:

- `html_bytes_before` is the decoded size of the original HTML.
- `html_bytes_after` is the decoded size of what was served, **HTML or Markdown**.

### Turn them on

1. **First deploy the receivers**: `ingress-handler.mjs`, and `forwarder.mjs` with its PostHog sink, on a
   Marque version that knows `metrics`. An older ingress answers `400`, and the event is lost.
2. Then turn on metrics or Markdown where the events are made: `--metrics` or `--markdown` for the
   overlay, or the same setting of another adapter. Markdown alone also adds `metrics`, for the `format`.

### Turn them off, or roll back

Turning both off again takes effect with the deployment that does it: new events are the base 10 fields.
The rows already stored stay valid and need no change.

**Before you go back to an older ingress or forwarder, empty the outbox:**

1. Turn off metrics and Markdown on every producer, and wait until no older deployment serves traffic.
2. Let the forwarder deliver what is pending or leased. Replay the dead letters, or delete those you do
   not need.
3. Check that this returns no rows, with the reader role:

```sql
SELECT delivery_state, count(*)
FROM "marque_analytics"."events"
WHERE delivery_state <> 'delivered' AND canonical_event::jsonb->'metrics' IS NOT NULL
GROUP BY delivery_state;
```

4. Then roll back the ingress first, and the forwarder after it. The other way round, the ingress could
   still store an event that the older forwarder cannot read.

An older forwarder cannot read an event with `metrics`, and dead-letters it as `poison`. If that
happened, the rows are still intact: upgrade again, then run `replay --include-poison`. Delivered rows
are never read again, so they can stay.

## Action events

**This outbox does not store `marque.action.v1` events.** The table is made for responses and agent
observations: every row needs a `result` and a `reason`, and the reports count rows as visits. An action
event has neither field, so it is refused, not stored in part. The refusal comes before any statement is
sent, so nothing in the database is read or changed:

| Where | Result |
|---|---|
| `commit()` | `{ status: "failed", reason: "unsupported_event", retryable: false }` |
| `enqueue()`, also behind `createQueueSink` | `{ ok: false, reason: "queue_rejected", retryable: false }` |
| `ingress-handler.mjs` | `503`, with `storageReason: "unsupported_event"` in its log. The sender takes a `503` for an outage and tries again, then **the event is lost** |

No setting or migration changes this. If a row with an action event is put into the table by other means,
the forwarder dead-letters it as `poison` and never sends it.

**Do not send action events to this ingress.** Use one of these instead:

- To buffer them: [Redis or Valkey](../../analytics/QUEUE.md#redis-and-valkey), or AWS SQS or SNS with
  `@komodoinsure/marque/analytics/aws`. Both carry the whole event and have no columns for it.
- To deliver them directly: `createHttpSink` to a collector that takes them, or `createPostHogSink`. The
  [reference file collector](../analytics-collector/README.md#configured-actions) does with
  `--include-actions`, and answers `400` without it.

Responses and agent observations can keep using this outbox at the same time.

## Who can do what

| Role | Can | Cannot | `statement_timeout` |
|---|---|---|---|
| Ingress | `INSERT` the 13 event columns, `SELECT` `id`, `idempotency_key` and `payload_sha256` | Read events, set any delivery field or `received_at`, update, delete | 2500 ms |
| Worker | `SELECT` everything, `UPDATE` the 13 delivery columns | Insert, delete, change a stored event | 5000 ms |
| Reader (optional) | `SELECT` everything | Write | 10000 ms |
| Maintenance (optional), or the owner | `SELECT`, `DELETE`, `UPDATE (updated_at)`, for retention. `pruneDelivered` uses `FOR UPDATE SKIP LOCKED`, which needs `UPDATE` on at least one column | Insert, change a stored event. The owner can do everything | 30000 ms, or yours |

- **The schema is private.** It is never `public`, has no row level security policy, and `PUBLIC`,
  `anon` and `authenticated` have every privilege on it revoked.
- **The roles keep what your database gives `PUBLIC`**, such as executing functions in `public`. Review
  that if the database holds other data.
- **Only the worker queue has a `consumer`.** The forwarder uses a new name for each run, and
  `createPostgresForwarder` throws without one. The ingress leaves it out, so its queue cannot
  receive.
- **`maxPending` is off by default.** It refuses new events while too many wait, which needs one more
  grant:

```sql
GRANT SELECT (delivery_state, environment) ON TABLE "marque_analytics"."events" TO "marque_analytics_ingress";
```

## Test and production stay apart

Every layer checks on its own, so one wrong setting is not enough to mix them:

1. Separate schemas and logins. The test roles have no access to `marque_analytics`.
2. Separate Vercel variables, tokens and secrets.
3. Both functions refuse an environment and schema that do not match, and `production` on a preview.
4. The ingress answers `403` to an event of the other environment (`allowedEnvironments`).
5. `createPostgresQueue({ environment })` neither stores nor touches such a row.
6. `createPostgresForwarder({ environment })` throws unless it matches its queue, and dead-letters
   such an event.
7. `createPostHogSink({ environment })` refuses it, and refuses a `testRunId` for production.

## When something fails

| What happens | Result |
|---|---|
| The ingress or Postgres is down | The page is served as usual. The Edge function tries 3 times within 10 seconds, then **the event is lost** |
| The ACK is lost, and the Edge function sends the event again | `200` with the `Idempotency-Key`, and still one row. Also after it was delivered: it is not forwarded again |
| A key comes back with a different event | `409` without the key. The stored row does not change |
| Two requests with one key arrive at once | One inserts. The other waits for it, inserts nothing, and looks the row up in a **second statement**. Under `READ COMMITTED` that has a new snapshot, so it sees the committed row and answers `200` or `409` |
| PostHog is down or slow | The event waits 1 minute, then twice as long each time, up to 1 hour. After 20 deliveries, roughly 14 hours, it is dead-lettered as `exhausted` |
| PostHog refuses the token or the setup | The event is deferred and the run ends with `503`. Deferred events are never dead-lettered for waiting, but each attempt counts as a delivery |
| A run stops before it started some of its events, after a deferral or at its deadline | `queue.release()` puts them back to `pending`. Neither `delivery_count` nor `retried` goes up. After a deferral they wait as long as the deferred event. If the release fails, they count as `retried` and stay leased until the lease ends |
| A delivery is still in flight when the grace period ends | The run cancels it and hands the event back, without raising `delivery_count`. It counts as `retried`, and is never dead-lettered for that |
| PostHog refuses the event itself, for example with `400` | Dead-lettered at once as `poison` |
| The forwarder crashes or times out | Its events stay leased for 60 seconds. A later run takes them again, with `FOR UPDATE SKIP LOCKED` |
| A stalled run wakes up after that | Its ack matches no row and fails as `queue_lease_lost` |
| The event was delivered, but the ack failed | It is sent again with the same key, so PostHog gets the same `uuid` and removes the repeat, though not at once |

Delivery is **at least once**. The lease (60 seconds) must be longer than the longest sink call
(`sinkMaxTotalMs`, 5 seconds), or `createPostgresForwarder` throws.

## Operate it

Run `maintenance.mjs` where `pg`, Marque and `forwarder.mjs` are, with its imports changed as in step 5.
Never put it in `api/`. Give it the variables from your secret store, not from the command line:

```sh
node maintenance.mjs inspect
node maintenance.mjs replay --limit 100
node maintenance.mjs prune --older-than-days 90
node maintenance.mjs report-sql
```

### Watch

Each run of the forwarder logs one JSON line, and `inspect` prints the same `queueStats`. Alert on:

| Signal | Meaning |
|---|---|
| `oldestUndeliveredAgeMs` or `pendingCount` keeps growing | The forwarder does not run, or cannot keep up |
| `expiredLeaseCount` stays above 0 | Runs die before they finish, or no run follows |
| `exhaustedDeadLetterCount` above 0 | The destination was down for too long. Replay |
| `poisonDeadLetterCount` above 0 | Events were refused for their content. Find out why first |
| `driverErrors` above 0 | The forwarder cannot use Postgres. See `reasons` |
| `deferred` above 0 | The destination refuses the setup, such as its token |
| Ingress `503` | Postgres or a setting. `storageReason` or `reason` says which. `unsupported_event` is an [action event](#action-events) sent to the wrong place |
| Ingress `401`, `403` | A wrong token, or a page, adapter or environment that is not listed |
| `analytics_http_error` from the Edge function | An event did not arrive |

**Also check from outside that the cron job ran.** A forwarder that never starts logs nothing, and
Vercel does not retry a failed run.

### Replay dead letters

Fix the cause, then run `replay`. It takes the oldest first, at most `--limit`, and leaves out `poison`
events, which would only fail again. Add `--include-poison`, best with `--id`, once you know why they
were refused and have fixed it. The `idempotency_key` never changes, so an event that did arrive the
first time keeps its PostHog `uuid`.

### Delete old events

`prune` needs `DELETE`, and `UPDATE` on one column for its row locks, so it reads
`MARQUE_ANALYTICS_PG_MAINTENANCE_URL`: the owner's, or the maintenance role's from the end of
`roles.sql`. Never store that URL in the Vercel project.

- It deletes only events that were received **and** delivered before the cutoff, and dead letters only
  with `--include-dead-letters`. Pending and leased events are never deleted.
- **A deleted key is forgotten.** A sender that repeats it would store the event again, so the command
  refuses anything younger than a day (`minAgeMs`). The Edge function retries for seconds.
- `isComplete: false` means that more is left. Run it again.

### Query the events

Use the reader role. `report-sql` prints seven queries. The first four work on every event: compact share,
decoded bytes saved, readers and top reasons. The other three read `metrics` from `canonical_event`:

- **Processing latency**: exact p50 and p95, in microseconds and milliseconds, by adapter, result, format
  and region. Each is the exact order statistic at index `floor(p * n)`, counted from 0: a value that was
  measured, and the upper median when `n` is even. ClickHouse's `quantileExact` in PostHog and
  `marque report` do the same, so all three agree on the same events. `percentile_disc` would not: it
  takes the lower median.
  `measured_requests` is the sample size. `zero_us_samples` counts the times too short for the host's
  clock: if there are many, the percentiles can be too low.
- **Estimated compressed bytes saved, by encoding and format.** A model from the build, not bytes on the
  wire.
- **The same by page**, with `unestimated_requests`: the compact visits without an estimate, which the sums
  leave out.

An event without `metrics`, or with a `null` there, is left out of a figure and never counted as 0.

For your own, always filter on `environment`, count errors apart from the compact share, and
sum bytes only where both sizes are known. The table holds no visitor data: only the event's own
fields, its key and its delivery state.

## What is verified, and how

| Scope | How |
|---|---|
| The ingress, queue, forwarder and PostHog sink, with fakes for Postgres and PostHog | Offline: `npm test` |
| The generated schema and grants, role limits, concurrent requests and workers, leases, replay and prune on a real local PostgreSQL 17. Also events with and without `metrics` together, on a table made by `schema.sql` and `roles.sql` as they are, and every query of `report-sql` | `node --test examples/analytics-postgres/postgres.live.mjs`. It starts a temporary server of its own |
| `schema.sql` and the grants in `roles.sql` | `npm test` compares them with the generators' output, and the PostgreSQL suite runs both files. **It logs in without passwords, and does not check the timeouts** |
| `ingress-handler.mjs`, `forwarder.mjs`, the commands of `maintenance.mjs` | Neither suite calls them. Try them on a preview first |

**Only a live deployment can show the rest.** Check on a preview, then again in production:

- [ ] The TLS handshake with the pooler, with your CA certificate
- [ ] The login of each custom role through the pooler, and its `SHOW statement_timeout`
- [ ] The scope of each Vercel variable, and the OIDC access of a protected preview
- [ ] That Vercel Cron calls the forwarder on schedule, and gets `200`
- [ ] That a test event shows up in PostHog itself. Its `200` is a receipt, not proof
