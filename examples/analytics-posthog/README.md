# PostHog dashboard for reader delivery

One command creates, and later updates, a PostHog dashboard with twelve insights for the events
that [`marque/analytics/posthog`](../../analytics/POSTHOG.md) sends. It works through `hog`,
the PostHog CLI, and holds no credentials of its own.

| Panel | Shows |
|---|---|
| Reader Requests Over Time | Daily requests by assistant |
| Top Enrolled Pages | Requests, compact rate, errors, decoded bytes saved, formats and latency coverage per page |
| Compact Share Over Time | `compact / (compact + original)`. Errors are left out |
| Original Responses & Reasons | Why the original page was served |
| Decoded Representation Bytes Saved | Decoded original HTML minus the HTML or Markdown served, not bytes on the wire. Unmeasured responses are counted apart |
| Reader Serving Errors by Reason | Page requests that failed |
| Outbox Worker Health & Delivery Issues | What each worker last reported. [Not enough on its own](#monitor-delivery-from-outside) |
| Processing Time Over Time | Daily p50 and p95 of the adapter's processing time, measured events only |
| Processing Time by Adapter, Result, Format & Region | The same, split up |
| Telemetry Coverage by Event Version | How many events are `base_v1` or `v1+metrics`, and what they measured |
| Estimated Compressed Savings by Encoding | Modeled `br` and `gzip` savings, not bytes on the wire. Responses without an estimate are apart |
| Estimated Compressed Savings by Page | The same per page, only where there is an estimate |

The last five need events with [metrics](../../analytics/POSTHOG.md#with-metrics). Without them the
coverage panel shows only `base_v1`, the encoding panel only `(unestimated)`, and the other three
stay empty. [How to read them](#reading-the-metrics-panels) is below.

- `provision-dashboard.mjs`: the command
- `dashboard-template.json`, `queries.sql`: its output for the example site `site.example`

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
changes nothing.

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

### Upgrade an earlier dashboard

The same `--apply` upgrades a dashboard with seven insights in place. Do the dry run first.

- The dashboard and its seven insights are updated. They keep their IDs, short IDs and links.
- "Decoded HTML Bytes Saved" is **renamed** to "Decoded Representation Bytes Saved", because it now
  covers Markdown too. It stays the same insight, found by its old name and its tags.
- Five insights are created and added.
- Tile layouts, your own tags, and the notes, widgets and insights you added are not touched.
  Nothing is deleted or duplicated.

If you had renamed one of Marque's insights yourself, it is no longer recognized and a new one is
created. Give it back its name first. If something of yours already has the new name, the run stops
before the first write.

**Once upgraded, do not run an older `provision-dashboard.mjs` against this dashboard.** It does not
recognize the renamed "Decoded Representation Bytes Saved" and creates a second insight, "Decoded
HTML Bytes Saved". The next run of this version then stops with `ambiguous_insight_match` until you
remove that duplicate.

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
insight you took off the dashboard. Your own tags, tile layout and extra tiles stay. To keep a
changed insight, duplicate it, rename the copy and remove its `marque:` tags. If you change
`--title`, you get a second dashboard that shares the same insights.

**If a run stops halfway**, it says how many writes PostHog confirmed. Fix the cause and run it
again. Do not run two at once: both could create the dashboard.

## Reading the metrics panels

**A missing value is never `0`.** Events without a processing time are left out of the latency
panels, and counted as `latency_unmeasured` in the coverage and page panels. Responses without an
estimate are `compressed_unestimated`, or have the encoding `(unestimated)`. Their byte sums show
`0` because nothing was added up, not because nothing was saved. A format or region that was not
reported is `(unreported)`, in parentheses so that it cannot be mistaken for a region's own name.

In the coverage and page panels `latency_measured + latency_unmeasured` is always `requests`. In the
coverage panel `compressed_estimated + compressed_unestimated` is always the delivered responses. An
event that claims a time but has none, or a negative one, is unmeasured.

- **p50 and p95 are exact samples.** They come from ClickHouse's `quantileExact`, which takes the
  one at index `floor(p * n)`. With an even number of samples, p50 is the upper of the two middle
  ones.
- **`zero_us_samples`** counts times of `0 µs`: measured, but shorter than the timer can show. Many
  of them mean that the true p50 is somewhere below the timer's resolution.
- **Compare within one adapter.** Each times its own span. On Cloudflare the clock only advances on
  I/O, so its times show waits rather than CPU work, and are often unmeasured. The daily chart
  mixes all adapters of the site: use the split table if you have more than one.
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

## Keep it apart from product metrics

Marque's events create no person and are not `$pageview`s, so visitors, sessions and web analytics
do not change. Two things still need care:

- An insight over **all events** includes them. Exclude `marque_reader_response` and
  `marque_worker_heartbeat` there.
- Every query pins one `marque_site` and one `marque_environment`, so test events never reach the
  production dashboard. Do the same in insights you add.

## Monitor delivery from outside

**PostHog cannot show events that never arrive.** If the worker stops, cron never fires or PostHog
is unreachable, the charts only go quiet, which looks like a day without assistants. The worker
panel has the same limit: its heartbeats take the same path. Set up these alerts somewhere that
does not depend on PostHog:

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

**Optional, inside PostHog:** alert when `minutes_since_heartbeat` in the worker panel reaches 30.
A healthy, idle worker reports only every 15 minutes, so a lower limit gives false alarms. This
catches a stopped worker while PostHog works, and nothing else. A worker that has been silent for
longer than the dashboard's range disappears from the table instead of turning red.

In that panel an empty outbox value means the latest heartbeat did not know it, for example
because the worker could not read the database. Treat it as a problem, not as `0`.

## Limits

- **The assistant is a hint.** It comes from the `User-Agent`, which anyone can send.
- **CDN cache hits are invisible.** Requests that never reach Marque are not counted.
- **Days follow the project's time zone.** A day without events has no point on the chart.
- **An insight opened by itself** has no date range until you pick one. The range belongs to the
  dashboard.
- **Repeats can count twice for a while.** PostHog removes redelivered events in the background.
