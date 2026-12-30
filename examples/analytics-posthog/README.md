# PostHog dashboard for reader delivery

One command creates, and later updates, a PostHog dashboard with twelve insights for the events
that [`@komodoinsure/marque/analytics/posthog`](../../analytics/POSTHOG.md) sends. It works through `hog`,
the PostHog CLI, and holds no credentials of its own.

| Panel | Shows |
|---|---|
| Requests by assistant | Daily requests from each assistant |
| Top pages | Requests, compact rate, errors, decoded bytes saved, formats and latency coverage per page |
| Compact responses | Daily `compact / (compact + original)`. Errors are left out |
| Why readers got the original | Why the original page was served. A safe fallback, not an error |
| Decoded bytes saved | Decoded original HTML minus the HTML or Markdown served, not bytes on the wire. Unmeasured responses are counted apart |
| Serving errors | Page requests that failed, by reason, page and adapter |
| Queue health | What each queue or outbox worker last reported. Empty with direct delivery. [Not enough on its own](#monitor-delivery-from-outside) |
| Processing time | Daily p50 and p95 of the adapter's processing time, measured events only |
| Latency by region | The same, split by adapter, result, format and region |
| Measurement coverage | How many events are `base_v1` or `v1+metrics`, and what they measured |
| Savings by format | Modeled `br` and `gzip` savings by encoding and format, not bytes on the wire. Responses without an estimate are apart |
| Savings by page | The same per page, only where there is an estimate |

In PostHog each insight is named `<label> · <siteId> (<environment>)`, such as
`Requests by assistant · site.example (production)`. What it shows comes first, so a narrow tile still says it.

**Direct or through a queue, the charts are the same.** Eleven of the panels read response events, which look
the same whether your site sends them [directly](../../analytics/POSTHOG.md#direct-or-durable) or through a
queue or outbox. Only `Queue health` needs a worker. With direct delivery it is empty on purpose, and you can
[leave it out](#direct-delivery---no-worker-health).

The last five need events with [metrics](../../analytics/POSTHOG.md#with-metrics). Without them
`Measurement coverage` shows only `base_v1`, `Savings by format` only `(unestimated)`, and the other three
stay empty. [How to read them](#reading-the-metrics-panels) is below.

**Four more panels are opt-in**, with [`--include-agent-observations`](#every-detected-agent---include-agent-observations):

| Panel | Shows |
|---|---|
| Agent visits over time | Daily visits by every detected agent, by kind |
| Detected agents and verification | Which agents came, whether that is verified, and what they got |
| Requested vs actual format | Whether an agent asked for Markdown, what it got, and why |
| Agent visits by page | The same per page |

**So are four panels about [actions](../../analytics/POSTHOG.md#marque_action)**, with
[`--include-actions`](#actions---include-actions):

| Panel | Shows |
|---|---|
| Actions shown | `exposure` events by alias and format |
| Action calls | `invocation` events by alias |
| Action results | `outcome` events by alias and result |
| Action conversions | `conversion` events by alias |

- `provision-dashboard.mjs`: the command
- `dashboard-template.json`, `queries.sql`: its output for the example site `site.example` with `--include-actions`:
  the twelve default panels, then those four

## Before you start

- Node 22 or newer, and a checkout of this repository.
- The PostHog CLI. The command reads the API schemas of the `hog` you have and adapts to them.
  Its names were matched to hog 1.3.4.
- A login with the scopes `dashboard:read`, `dashboard:write`, `insight:read`, `insight:write`
  and `query:read`:

```sh
hog auth login
hog auth status   # the project must be the one you want to change
```

**Keep keys out of arguments and git.** The command has no option for a key and refuses unknown
arguments without repeating them. The project token that your site's sink uses can only write
events, and is not needed here.

## Deploy

Run these from the repository root. Replace `site.example` with the `siteId` your sink sends,
and `<PROJECT_ID>` with the number in your PostHog URL.

**1. Read the plan.** Offline: it never runs `hog`.

```sh
node examples/analytics-posthog/provision-dashboard.mjs --site site.example --plan
```

**2. Dry run.** Checks the project, all twelve queries and every API input with `hog`, and
changes nothing. With `--no-worker-health` there are eleven queries. `--include-agent-observations` and
`--include-actions` add four each.

```sh
node examples/analytics-posthog/provision-dashboard.mjs --site site.example --dry-run --project-id <PROJECT_ID>
```

**3. Apply.**

```sh
node examples/analytics-posthog/provision-dashboard.mjs --site site.example --apply --project-id <PROJECT_ID>
```

**4. Run it again whenever you like**, for example after updating Marque. It updates the same
dashboard and insights. Each site and environment gets its own:

```sh
node examples/analytics-posthog/provision-dashboard.mjs --site docs.site.example --environment production --apply --project-id <PROJECT_ID>
```

**5. Check it with test events.** Send some with `environment: "test"` and a `testRunId`, then
give them a dashboard of their own, or look for one run:

```sh
node examples/analytics-posthog/provision-dashboard.mjs --site site.example --environment test --apply --project-id <PROJECT_ID>

HOG_PROJECT_ID=<PROJECT_ID> hog query run "SELECT timestamp, event, properties.marque_page, properties.marque_result
  FROM events WHERE properties.marque_site = 'site.example' AND properties.marque_environment = 'test'
  AND properties.marque_test_run_id = '<RUN_ID>' AND timestamp >= now() - INTERVAL 1 DAY
  ORDER BY timestamp DESC LIMIT 50"
```

To run one panel's query by itself:

```sh
node examples/analytics-posthog/provision-dashboard.mjs --site site.example |
  node -e 'const { blueprint } = JSON.parse(require("node:fs").readFileSync(0));
    console.log(blueprint.panels.find(({ key }) => key === "top_pages").standaloneSql)' |
  HOG_PROJECT_ID=<PROJECT_ID> hog query run -
```

### Direct delivery: `--no-worker-health`

If your site sends straight to PostHog, with no queue or outbox, add this flag to every command:

```sh
node examples/analytics-posthog/provision-dashboard.mjs --site site.example --no-worker-health --apply --project-id <PROJECT_ID>
```

You get eleven insights, without `Queue health` (`delivery_health`). The dashboard's own description then points
to runtime error logs and live checks instead of a worker.

**If the dashboard already has `Queue health`**, for example because you moved from an outbox to direct
delivery, the flag updates the other eleven and leaves that one exactly as it is, even under its old name. Nothing
is deleted. Remove the tile in PostHog if you no longer want it. Later runs with the flag do not add it back. A run
without the flag does.

### Every detected agent: `--include-agent-observations`

A collector with `observeAgents: true` also records agents that are not one of the three named readers, such as
`OAI-SearchBot` or `FirecrawlAgent`, and clients that ask for Markdown. They arrive as
[`marque_agent_observation`](../../analytics/POSTHOG.md#marque_agent_observation). Add this flag to get four insights
about them, after the others:

```sh
node examples/analytics-posthog/provision-dashboard.mjs --site site.example --include-agent-observations --apply --project-id <PROJECT_ID>
```

That makes 16 insights. A site that sends directly, such as one on Vercel with `--analytics-posthog`, uses both flags
and gets 15:

```sh
node examples/analytics-posthog/provision-dashboard.mjs --site site.example \
  --no-worker-health --include-agent-observations --apply --project-id <PROJECT_ID>
```

- **The other panels do not change.** They read only `marque_reader_response`, and an observation never has that name.
  Adding the flag to an existing dashboard keeps every insight, ID and name.
- **The four panels count both names:** the named readers and all other agents, once per visit. They need
  `marque_agent_schema`, so reader responses from before `observeAgents` are not in them, and they stay
  empty until it is on.
- **A later run without the flag** neither updates nor removes them. To be rid of them, delete them in PostHog.
- **With a Postgres outbox from an earlier version**, run the migration SQL in [QUEUE.md](../../analytics/QUEUE.md) before
  you turn on `observeAgents`. Marque does not do it for you.

In these panels:

- **`claimed` is a name that anyone can send.** `verified` means that the host or a signature check confirmed it.
- **`reader`** is mostly the three named readers. **`unknown`** is a client that asked for Markdown without a known name,
  or one whose signals contradict each other. Their family is `(unidentified)`.
- **`requested_format`** is `markdown` when the `Accept` header prefers it, else `default`. `actual_format` is
  `(passthrough/unknown)` when no format was reported, as on errors and some originals. Look at `reason` for why
  an agent that asked for Markdown did not get it.

### Actions: `--include-actions`

A site can count its [configured actions](../../README.md#optional-configured-actions) as
[`marque_action`](../../analytics/POSTHOG.md#marque_action) events. Marque's adapters send the `exposure` ones when you
give them `actionIds`. Your own endpoint sends the rest. Add this flag to get four insights about them, after all others:

```sh
node examples/analytics-posthog/provision-dashboard.mjs --site site.example --include-actions --apply --project-id <PROJECT_ID>
```

It works with the other two flags. All three together make 19 insights.

- **Four totals, not a funnel.** Each panel counts the events of one stage. Nothing links an exposure to a call, or a
  call to a conversion, and calls come from any client. Do not divide one panel by another, or build a PostHog funnel or
  unique user count from these events: all events of a stage share one `distinct_id`.
- **An empty panel is not a zero.** It also means that nobody sends that stage. Marque itself only sends exposures.
- **The other panels do not change.** None of them reads `marque_action`.
- **A later run without the flag** neither updates nor removes the four. To be rid of them, delete them in PostHog.

### Upgrade an earlier dashboard

The same `--apply` upgrades a dashboard with seven insights (`0.1`) or twelve (`0.2.0`) in place. Do the dry run
first.

- **All of Marque's insights are renamed**, from `Marque [<site>/<environment>] <old title>` to
  `<label> · <site> (<environment>)`. "Marque [site.example/production] Reader Requests Over Time" becomes
  "Requests by assistant · site.example (production)". Each stays the same insight, found by its old name and its
  tags. "Decoded bytes saved" is found by either of its earlier titles, "Decoded HTML Bytes Saved" and "Decoded
  Representation Bytes Saved".
- **IDs, short IDs and links stay.** So do the tile layout, your own tags, the dashboard's name and tags, and the
  notes, widgets and insights you added. Descriptions and queries are updated.
- **A dashboard with seven insights gets the five newer ones.** Nothing is deleted or duplicated.
- **With `--no-worker-health`**, `Queue health` is neither updated nor created.
  [See above](#direct-delivery---no-worker-health).

If you had renamed one of Marque's insights yourself, it is no longer recognized and a new one is
created. Give it back its name first. If something of yours already has the new name, the run stops
before the first write.

**Once upgraded, do not run an older `provision-dashboard.mjs` against this dashboard.** It recognizes none of the
new names, so it creates a second copy of every insight it knows. The next run of this version then stops with
`ambiguous_insight_match`. To recover, delete the copies whose names start with `Marque [`, and run this version
again.

Update the HTTP ingress and the workers that send to PostHog before you turn metrics on, in
[this order](../../analytics/POSTHOG.md#upgrade-in-this-order). The dashboard can come before or
after that: it reads both kinds of event.

### Options

| Option | Default |
|---|---|
| `--site <siteId>` | required |
| `--environment <production\|test>` | `production` |
| `--title <title>` | `Marque AI Reader Delivery — <site> (<environment>)` |
| `--days <1..365>` | `14`: the dashboard's default range |
| `--project-id <id>` | required for `--apply` |
| `--host <url>` | the host `hog` is logged in to, such as `https://us.posthog.com` |
| `--hog-bin <path>` | `hog` |
| `--no-worker-health` | off. Leaves out `Queue health`, for [direct delivery](#direct-delivery---no-worker-health) |
| `--include-agent-observations` | off. Adds [four insights about every detected agent](#every-detected-agent---include-agent-observations) |
| `--include-actions` | off. Adds [four insights about actions](#actions---include-actions) |
| `--emit-template <path>`, `--emit-sql <path>` | write the JSON or SQL offline, then exit |

Results are JSON on stdout, problems are one line on stderr. Exit codes: `0` ok, `4` error or
refused by a guard, `5` usage.

## What it will not do

All reads and guards run before the first write.

- **Change the wrong project.** `hog auth status` must report exactly `--project-id`, or it stops
  with `project_id_mismatch`. Each project has its own `hog` login. If you have several, choose
  one with `HOG_PROJECT_ID` or a `posthog.json`. `--host` must match too.
- **Save a broken query.** One query that HogQL refuses stops the run.
- **Take over your work.** It changes an object only if the name is exact, or is the one an earlier
  version of Marque gave that insight, and all of Marque's tags are there: `marque:managed`, `marque:dashboard:reader-delivery:v1`, `marque:site:<site>`,
  `marque:env:<environment>`, and `marque:panel:<key>` on insights.
- **Delete anything**, or take an insight off another dashboard.

| Refusal | What to do |
|---|---|
| `unmanaged_dashboard_conflict`, `unmanaged_insight_conflict` | Something without all the tags has a name that Marque needs for a new or renamed object. Rename it. Beside a managed object that already has the name it is no conflict, and is left alone |
| `ambiguous_dashboard_match`, `ambiguous_insight_match` | Two managed copies, such as a duplicate made by hand, or one with the old and one with the new name after [an older version ran](#upgrade-an-earlier-dashboard). Rename or delete one |
| `insight_dashboards_unknown` | `hog` does not say where the insight is used. Add it to the dashboard by hand, then run again |
| `list_incomplete` | PostHog did not return every object, so a conflict could be missed |
| `tool_unavailable`, `tool_schema_unsupported` | Update `hog`, or run `hog api refresh` |

**An update puts back** the title, descriptions, queries, date range and property filters, and any
insight you took off the dashboard, except `Queue health` with `--no-worker-health`. Your own tags, tile layout and extra tiles stay. To keep a
changed insight, duplicate it, rename the copy and remove its `marque:` tags. If you change
`--title`, you get a second dashboard that shares the same insights.

**If a run stops halfway**, it says how many writes PostHog confirmed. Fix the cause and run it
again. Do not run two at once: both could create the dashboard.

## Reading the metrics panels

**A missing value is never `0`.** Events without a processing time are left out of the latency
panels, and counted as `latency_unmeasured` in `Measurement coverage` and `Top pages`. Responses without an
estimate are `compressed_unestimated`, or have the encoding `(unestimated)`. Their byte sums show
`0` because nothing was added up, not because nothing was saved. A format or region that was not
reported is `(unreported)`, in parentheses so that it cannot be mistaken for a region's own name.

In `Measurement coverage` and `Top pages`, `latency_measured + latency_unmeasured` is always `requests`. In
`Measurement coverage`, `compressed_estimated + compressed_unestimated` is always the delivered responses. An
event that claims a time but has none, or a negative one, is unmeasured.

- **p50 and p95 are exact samples.** They come from ClickHouse's `quantileExact`, which takes the
  one at index `floor(p * n)`. With an even number of samples, p50 is the upper of the two middle
  ones.
- **`zero_us_samples`** counts times of `0 µs`: measured, but shorter than the timer can show. Many
  of them mean that the true p50 is somewhere below the timer's resolution.
- **Compare within one adapter.** Each times its own span. On Cloudflare the clock only advances on
  I/O, so its times show waits rather than CPU work, and are often unmeasured. `Processing time`
  mixes all adapters of the site: use `Latency by region` if you have more than one.
- **Compressed savings are a model.** Both sizes are worked out during the build with one codec, the
  one the request's `Accept-Encoding` prefers. Your host may compress differently, and PostHog
  never sees the bytes that were sent. An adapter that makes no estimate is `(unestimated)`.
- **Decoded savings are another number.** They compare text sizes before compression, so do not add
  the two up.

To look at one kind of event in a query of your own, inside the site and environment filters:

```sql
AND properties.marque_metrics_schema = 'marque.metrics.v1'  -- with metrics
AND properties.marque_metrics_schema IS NULL                -- base v1, from before or without metrics
```

## Query agent visits yourself

These need events from a collector with `observeAgents`. Which agents came, and whether that is verified:

```sql
SELECT coalesce(nullIf(toString(properties.marque_agent_family), ''), '(unidentified)') AS family,
  properties.marque_agent_verification AS verification, count() AS visits
FROM events
WHERE event IN ('marque_reader_response', 'marque_agent_observation')
  AND properties.marque_site = 'site.example' AND properties.marque_environment = 'production'
  AND properties.marque_agent_schema = 'marque.agent.v1'
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY family, verification ORDER BY visits DESC, family ASC, verification ASC LIMIT 50
```

What the visits that asked for Markdown got:

```sql
SELECT properties.marque_result AS result,
  coalesce(nullIf(toString(properties.marque_format), ''), '(passthrough/unknown)') AS actual_format,
  properties.marque_reason AS reason, count() AS visits
FROM events
WHERE event IN ('marque_reader_response', 'marque_agent_observation')
  AND properties.marque_site = 'site.example' AND properties.marque_environment = 'production'
  AND properties.marque_agent_schema = 'marque.agent.v1'
  AND coalesce(toString(properties.marque_prefers_markdown), 'false') = 'true'
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY result, actual_format, reason ORDER BY visits DESC, result ASC, actual_format ASC, reason ASC LIMIT 50
```

To see all other agents alone, use `event = 'marque_agent_observation'`. The panels' own queries come from
`--include-agent-observations --emit-sql <path>`. `queries.sql` does not have them.

## Keep it apart from product metrics

Marque's events create no person and are not `$pageview`s, so visitors, sessions and web analytics
do not change. Two things still need care:

- An insight over **all events** includes them. Exclude `marque_reader_response`, `marque_agent_observation`,
  `marque_action` and `marque_worker_heartbeat` there.
- Every query pins one `marque_site` and one `marque_environment`, so test events never reach the
  production dashboard. Do the same in insights you add.

## Monitor delivery from outside

**PostHog cannot show events that never arrive.** If delivery fails or PostHog is unreachable, the charts only go
quiet, which looks like a day without assistants. Watch delivery somewhere that does not depend on PostHog. What to
watch depends on how your site sends.

### Direct delivery (no queue or outbox)

There is no worker, so do not expect heartbeats in `Queue health`. Watch these instead:

| Check | Source | Start with |
|---|---|---|
| Events are lost | Your host's runtime error logs. Vercel static and overlay builds log one `analytics_posthog_error` line for each | any `auth_failed`, `invalid_*`, `missing_*` or `vercel_env_mismatch` in production, or more than a few of the others in an hour |
| Events still arrive | A live check: request an enrolled page as a reader, then look for the event in PostHog | once a day, and after each deployment |

```sh
curl -sS -o /dev/null -A 'Claude-User/1.0' https://site.example/pricing/

HOG_PROJECT_ID=<PROJECT_ID> hog query run "SELECT timestamp, properties.marque_page, properties.marque_result
  FROM events WHERE event = 'marque_reader_response' AND properties.marque_site = 'site.example'
  AND properties.marque_environment = 'production' AND timestamp >= now() - INTERVAL 15 MINUTE
  ORDER BY timestamp DESC LIMIT 20"
```

- **The live check counts as a visit.** On production, leave it out when you read small numbers.
- **It catches what the log cannot:** work that the host ended early, and a valid token for the wrong project, which
  PostHog can still answer with `200`.
- **If you wired `createPostHogSink` yourself**, it logs only what your `onError` writes. Without that hook, a lost
  event leaves no trace.

A lost event cannot be sent again. [Direct or durable](../../analytics/POSTHOG.md#direct-or-durable) compares the
two.

### Queue or outbox delivery

If the worker stops or cron never fires, the charts go quiet too. `Queue health` has the same limit: its heartbeats
take the same path. Set up these alerts:

| Alert | Source | Start with |
|---|---|---|
| Events are waiting too long | `queue.inspect()`: `oldestUndeliveredAgeMs` | over 15 minutes |
| The outbox is growing | `queue.inspect()`: `pendingCount` | well above a normal peak |
| Events were given up | `queue.inspect()`: `deadLetterCount` | above 0 |
| `inspect()` fails | it throws, or does not answer in time | twice in a row |
| The worker failed | the exit code or status of the cron job | any failure |
| The worker did not run | a dead man's switch that each finished run pings | two missed runs |

`queue` is the Postgres outbox from [`analytics/postgres.mjs`](../../analytics/postgres.mjs). Run
the check from another scheduler than the worker's, or one outage silences both.

**Optional, inside PostHog:** alert when `minutes_since_heartbeat` in `Queue health` reaches 30.
A healthy, idle worker reports only every 15 minutes, so a lower limit gives false alarms. This
catches a stopped worker while PostHog works, and nothing else. A worker that has been silent for
longer than the dashboard's range disappears from the table instead of turning red.

In that panel an empty outbox value means the latest heartbeat did not know it, for example
because the worker could not read the database. Treat it as a problem, not as `0`.

## Limits

- **The assistant is a hint.** It comes from the `User-Agent`, which anyone can send. So does every agent that is only
  `claimed`.
- **CDN cache hits are invisible.** Requests that never reach Marque are not counted.
- **Days follow the project's time zone.** A day without events has no point on the chart.
- **An insight opened by itself** has no date range until you pick one. The range belongs to the
  dashboard.
- **Repeats can count twice for a while.** PostHog removes redelivered events in the background.
