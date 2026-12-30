# Reference analytics collector

A small server that receives `marque.response.v1` events from
[`createHttpSink`](../../analytics/README.md#reliable-http-delivery) and stores
them in a local file for `marque report`. One Node file, no dependencies, Node 22
or newer. It can also take [agent observations](#observing-agents) and events for
[configured actions](#configured-actions). Both are off by default.

- **Durable before the ACK.** An event is confirmed only after it is fsynced.
- **Deduplicated.** Retries with the same `Idempotency-Key` are stored once, also
  after a restart.
- **Ingest-only.** The token can add events. No route reads them back.

It is meant for pilots and other low-to-moderate volume. Read [Limits](#limits)
before you rely on it.

## Quick start

Keep the token and the data outside the source checkout, so they cannot be
committed. In a POSIX shell, from the repository root:

```sh
# 1. A private state directory
COLLECTOR_DIR="${HOME}/.local/state/marque-collector"
mkdir -p "$COLLECTOR_DIR" && chmod 700 "$COLLECTOR_DIR"

# 2. A random token, mode 0600. Running this again keeps the existing one.
[ -e "$COLLECTOR_DIR/token" ] || node -e '
  const token = require("node:crypto").randomBytes(32).toString("base64url");
  require("node:fs").writeFileSync(process.argv[1], token + "\n", { flag: "wx", mode: 0o600 });
' "$COLLECTOR_DIR/token"

# 3. Start the collector
node examples/analytics-collector/collector.mjs \
  --data-dir "$COLLECTOR_DIR/data" --token-file "$COLLECTOR_DIR/token"
```

In another terminal, also from the repository root:

```sh
curl http://127.0.0.1:8787/healthz   # {"ok":true}

# Once events have arrived
node cli/check.mjs report "${HOME}/.local/state/marque-collector/data/events.jsonl"
```

With the package installed, `marque report <file>` prints the same report.

You can set `MARQUE_COLLECTOR_TOKEN` instead of `--token-file`, but not both.
There is no `--token` option, because other users can see command lines. The token
file cannot be a symlink. Kubernetes mounts secrets as symlinks, so use the
variable there.

Then point your site at it. The sending side uses its own variable names, the same
as Marque's prebuilt Vercel output:

```js
// From an installed package. In a source checkout, import ./analytics/http.mjs
// relative to the repository root.
import { createHttpSink } from "@komodoinsure/marque/analytics/http";

const sink = createHttpSink({
  url: () => process.env.MARQUE_ANALYTICS_URL,     // https://collector.example.com/v1/events
  token: () => process.env.MARQUE_ANALYTICS_TOKEN, // the token the collector was started with
});
```

To try both on one machine, add `allowLoopbackHttp: true` and use
`http://127.0.0.1:8787/v1/events`.

## Put TLS in front

The collector speaks plain HTTP and listens on `127.0.0.1` only. `createHttpSink`
requires `https:`, so run a reverse proxy on the same host. With Caddy:

```
collector.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

The proxy must pass the `Authorization` and `Idempotency-Key` request headers and
the `Idempotency-Key` response header, as Caddy and nginx do by default. It is
also the place for rate limits. If you change `--host`, do not expose the port to
the internet without TLS.

## Options

| Option | Environment | Default |
|---|---|---|
| `--data-dir <dir>` | `MARQUE_COLLECTOR_DATA_DIR` | required, created if missing |
| `--token-file <path>` | `MARQUE_COLLECTOR_TOKEN` (the token itself) | one is required |
| `--host <host>` | `MARQUE_COLLECTOR_HOST` | `127.0.0.1` |
| `--port <port>` | `MARQUE_COLLECTOR_PORT` | `8787` |
| `--path <path>` | | `/v1/events` |
| `--max-body-bytes <n>` | | `4096` |
| `--observe-agents` | | off. See [Observing agents](#observing-agents) |
| `--include-actions` | | off. See [Configured actions](#configured-actions) |

`SIGINT` and `SIGTERM` finish the requests in progress, then stop. Exit codes: `0`
ok, `4` error, `5` usage.

Refused and failed requests are logged to stderr as JSON lines with fixed fields:
method, route name, status, outcome, error, reason and duration. Logs never hold
the token, URL, headers, body or IP address. Your proxy's own logs may.

## HTTP contract

`POST /v1/events` takes one event as plain JSON, with `Authorization: Bearer
<token>`, `Content-Type: application/json` and an `Idempotency-Key`.

| Status | Meaning | `Idempotency-Key` in the response |
|---:|---|---|
| `201` | Stored | yes |
| `200` | Already stored under this key | yes |
| `400` | Bad key, length, JSON or event | no |
| `401` | Bad or missing token | no |
| `408` | Body took longer than 5 seconds | no |
| `409` | Key already used for a different event | no |
| `413` | Body too large | no |
| `415` | Not uncompressed UTF-8 JSON | no |
| `503` | Not stored; try again | no |

Only a response with the matching key is an ACK. `createHttpSink` retries `408` and
`503`, and treats the other refusals as final.

`GET /healthz` needs no token and returns `{"ok":true}`. It shows that the process
answers, not that the disk is healthy. Every other path is a `404`.

An event may carry the optional `metrics` object of `marque.metrics.v1`: format,
processing time, region and compressed sizes. The collector checks it and stores it
with the event, next to events without it. It is part of what a key stands for: the
same key with other `metrics` is a `409`, while another order of the JSON keys is still
a duplicate.

The same goes for `agent` and `format`, which a site with `observeAgents` adds to a
`marque.response.v1` event. They need no option here. The other two schemas do. Without
its option, an event is a `400 invalid_event` and reaches no file:

| Event | Taken |
|---|---|
| `marque.response.v1` | Always |
| `marque.agent_observation.v1` | With `--observe-agents` |
| `marque.action.v1` | With `--include-actions` |

The two options are independent: use either, both or neither.

Only events that match their schema exactly are stored. An unknown field, an unknown agent
name, or an agent that contradicts the event's `reader` is a `400` with a fixed `reason`,
such as `invalid_agent` or `invalid_action`. The value itself is never echoed or logged.

Senders do not retry a `400`, so a refused event is lost, and a queue worker in front of
this collector dead-letters it as `poison`.

## Storage and recovery

| File | Contents |
|---|---|
| `journal.jsonl` | The authority: each event with its `Idempotency-Key` |
| `events.jsonl` | The same events alone, in the same order, for `marque report`. Only `marque.response.v1` |
| `agent-observations.jsonl` | The `marque.agent_observation.v1` events alone, in the same order. Only with `--observe-agents` |
| `actions.jsonl` | The `marque.action.v1` events alone, in the same order. Only with `--include-actions` |
| `.collector.lock` | Which process is using the directory |

Each event is written and fsynced to the journal, then to the file for its schema,
then confirmed. At startup the collector checks all its files in full:

- **An unfinished last line**, as a crash leaves, is dropped. It was never
  confirmed.
- **Events missing from the end of `events.jsonl`, `agent-observations.jsonl` or
  `actions.jsonl`** are restored from the journal. A file that is missing altogether is
  made again.
- **Anything else** stops startup and changes no file: an invalid line, an
  edited event, or an event the journal does not have. Look before you repair,
  since confirmed events may be affected.

Do not edit, move or truncate these files while the collector runs. Reading them
is safe.

### Turning metrics on

An older collector refuses events with `metrics` as `400 invalid_event`, which
senders do not retry. So **upgrade the collector first**, and only then the sites that
send `metrics`.

An older collector also cannot start on files that hold such events: it stops with
`corrupt_journal` and changes nothing. To roll back, first turn `metrics` off at the
sites, then archive the files as described in [Limits](#limits).

### Observing agents

A site with [`observeAgents`](../../analytics/README.md#observe-agents) also sends
`marque.agent_observation.v1` events, about agents other than the three readers. Start
the collector with `--observe-agents` to take them:

```sh
node examples/analytics-collector/collector.mjs \
  --data-dir "$COLLECTOR_DIR/data" --token-file "$COLLECTOR_DIR/token" --observe-agents
```

In code it is `observeAgents: true`, for `createCollectorServer` and
`createCollectorStore`. Anything but a boolean is an `invalid_options` error.

**`events.jsonl` stays clean.** It never holds an observation, so reports and scripts that
read it keep counting reader visits only. For the other agents, run:

```sh
node cli/check.mjs report "${HOME}/.local/state/marque-collector/data/agent-observations.jsonl"
```

All kinds share `journal.jsonl` and its keys: one key stands for one event, whichever
schema it has.

**To turn it on**, in this order:

1. Upgrade the collector, and restart it with `--observe-agents`. An existing data
   directory needs no conversion: the first start adds an empty `agent-observations.jsonl`
   and leaves the other files as they are.
2. Turn on `observeAgents` at the sites. A site that is ahead of its collector loses those
   events, because a `400` is final.

**To turn it off** or go back to an older version:

1. Turn `observeAgents` off at the sites, and wait until no older deployment serves traffic.
   Empty any queue in front of the collector.
2. Stop the collector and archive its files as described in [Limits](#limits).
3. Start it without `--observe-agents`.

**Once the journal holds an observation, the collector does not start without
`--observe-agents`.** It stops with `corrupt_journal` and changes no file, because starting
would mean dropping events it has confirmed. Your data is fine: add the option again, or
archive the files first. Until the first observation arrives, you can remove the option
freely. A version from before agents also stops on events with `agent`.

### Configured actions

A site that publishes events for its
[configured actions](../../README.md#optional-configured-actions) sends `marque.action.v1`:
one event for each exposure, invocation, outcome or conversion. Start the collector with
`--include-actions` to take them:

```sh
COLLECTOR_DIR="${HOME}/.local/state/marque-collector"
node examples/analytics-collector/collector.mjs \
  --data-dir "$COLLECTOR_DIR/data" --token-file "$COLLECTOR_DIR/token" --include-actions
```

Add `--observe-agents` too if you use it. In code it is `includeActions: true`, for
`createCollectorServer` and `createCollectorStore`. Anything but a boolean is an
`invalid_options` error.

Once events have arrived, in another terminal:

```sh
node cli/check.mjs report "${HOME}/.local/state/marque-collector/data/actions.jsonl"
```

With the package installed, that is `marque report <file>`. The report counts production
events only, so add `--environment all` while you test with `environment: "test"`.

**Actions are counted on their own.** They go to `actions.jsonl` and never to
`events.jsonl` or `agent-observations.jsonl`, so they change neither reader visits nor agent
observations. The report on `actions.jsonl` counts them by action, page, stage and reader.
It also counts exposures by format and outcome events by outcome, as only those carry one.
The file holds only actions, so the text report leaves out the reader totals, and with
`--json` they are zero. These are independent counts: nothing in an event joins an
invocation to its outcome, or to a visit.

They use the same `journal.jsonl` and keys as the other events. The same key with another
field or schema is a `409`, while another order of the JSON keys is a duplicate.

**To turn it on**, in this order:

1. Upgrade the collector, and restart it with `--include-actions`. An existing data
   directory needs no conversion: the first start adds an empty `actions.jsonl` and leaves
   the other files as they are.
2. Upgrade any queue workers and ingress in front of it, as described in
   [`QUEUE.md`](../../analytics/QUEUE.md#events-for-configured-actions).
3. Turn on action events at the sites. A site that is ahead of its collector loses them,
   because a `400` is final.

**To turn it off** or go back to an older version:

1. Turn action events off at the sites, and wait until no older deployment serves traffic.
   Empty any queue in front of the collector.
2. Stop the collector and archive its files as described in [Limits](#limits).
3. Start it without `--include-actions`.

**Once the journal holds an action, the collector does not start without
`--include-actions`.** Like with `--observe-agents`, it stops with `corrupt_journal` and
changes no file, and your data is fine: add the option again, or archive the files first.
Until the first action arrives, you can remove the option freely. A version from before
`--include-actions` stops on a journal with an action too.

## Custom store

To put events somewhere else, such as a queue, call `createCollectorServer` with a
`store` instead of a `dataDir`. The routes, authentication, request checks and
shutdown stay the same. The command line always uses files.

```js
const collector = createCollectorServer({
  token,
  store: {
    // Called only for authenticated, valid events.
    async commit(key, line, event) {
      await enqueueDurably({ idempotencyKey: key, event }); // your code; throws if it fails
      return { status: "created" };
    },
    // open() and close() are optional.
  },
});
await collector.listen();
```

`commit` resolves to a `status` of `created` (`201`), `duplicate` (`200`) or
`conflict` (`409`). An error or any other result is a `503` without a key, so the
sender retries. Return `created` or `duplicate` only once the event is durable. The
storage, recovery and deduplication described above belong to the file store; a
custom store provides its own.

Add `observeAgents: true` to give your store `marque.agent_observation.v1` events too.
Add `includeActions: true` to give it `marque.action.v1` events. Tell the kinds apart by
`event.schema`: an observation has an `agent` and no `reader`, and an action has neither a
`result` nor a `reason`. Without its option, your store never sees an event of that kind.

## Limits

These apply to the file store.

**One process per data directory, on a local disk.** Two writers could overwrite
each other's events, so a second one is refused with `data_dir_locked`. Node has
no `flock`, so the lock is a file that records the process ID and hostname:

- After a crash on the same host, the next start sees that the process is gone and
  takes over.
- If it cannot be sure, it refuses to start. This happens when another process now
  has the recorded ID, when the hostname changed, when a crash interrupted the
  takeover itself, and in containers, where a restarted collector often has the
  same ID as before. Make sure no collector uses the directory, then delete
  `.collector.lock` and, if present, `.collector.lock.reclaim`.
- NFS and other shared or network filesystems are not supported.

**Growth is not managed.** The files only grow, and nothing rotates them. Every
key is held in memory, and all files are read into memory at startup, so memory
use and startup time grow with them. `marque report` reads at most 1,000,000 lines
and 256 MiB. To archive:

1. Stop the collector.
2. Move `journal.jsonl`, `events.jsonl` and, if present, `agent-observations.jsonl` and
   `actions.jsonl` away together.
3. Start it again.

Keys in the archive are forgotten, so a retry that spans the move is stored again.
For high volume, use a database that follows the same HTTP contract.

**Events can still be lost before they arrive.** `createHttpSink` gives up after its
retry budget and keeps no queue of its own.
