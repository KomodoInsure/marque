# Releasing Marque

Marque is published to npm as `@komodoinsure/marque`, and you can also build
reproducible offline release artifacts locally. These are the files for `0.6.2`,
licensed under `AGPL-3.0-only`:

| Artifact | Command | Output | Use |
| --- | --- | --- | --- |
| Curated source archive | `npm run release:source` | `release/dist/marque-source-0.6.2.tar.gz` and `.tar.gz.sha256` | The full self-hosted tree: core, cache, analytics, CLI, adapters, integration suite, agent-discovery and agent-observation examples, contributing guide, Marque logos, host icons, CI |
| Reproducible npm package: core + cache + analytics + CLI + build-only Vercel overlay | `npm run release:package` | `release/dist/komodoinsure-marque-0.6.2.tgz` and `.tgz.sha256` | Vendor and pin in a separate site repository (or verify alongside npm), then `npx marque check`, `npx marque audit`, `npx marque report` or `@komodoinsure/marque/vercel/overlay` in its build script |
| The same files, packed by npm | `npm pack` | `komodoinsure-marque-0.6.2.tgz` | A quick local `npm install`. Its bytes depend on the npm version, so it has no checksum file |

The builds read the working tree and need no network access, dependencies or
credentials. `release/dist/` and `*.tgz` are git-ignored.

## Build

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
npm test
npm run release:source            # fails closed, writing nothing, if any curated file is missing
npm run release:package           # release/dist/komodoinsure-marque-0.6.2.tgz, fails closed the same way
npm pack                          # optional: komodoinsure-marque-0.6.2.tgz in the current directory, packed by npm
```

Every curated file is required, including the whole CLI (`cli/check.mjs`, `audit.mjs`,
`report.mjs`, `analyze.mjs`, `format.mjs`, `headers.mjs`, `measure.mjs`, `transport.mjs`,
`rehearse.mjs`, `rehearse-worker.mjs`, `rehearse-answer.mjs`, `rehearse-replay.mjs`,
`experiment.mjs`, `experiment-score.mjs`, `example-plan.json`, `example-pairs.json`,
`README.md`, `MEASURE.md`, `REHEARSE.md`, `EXPERIMENT.md`),
the Markdown converter (`core/markdown.mjs`), the form reader and configured actions (`core/actions.mjs`), the `Accept` negotiation module
(`core/negotiation.mjs`), agent detection (`core/agents.mjs`) and
their tests (`core/markdown.test.mjs`, `actions.test.mjs`, `declared-actions.test.mjs`, `negotiation.test.mjs`, `optimize-markdown.test.mjs`,
`agents.test.mjs`),
the portable cache and its guide (`cache/index.mjs`, `policy.mjs`, `memory.mjs`, `front.mjs`, `redis.mjs`,
`README.md`) with its store conformance suite and tests (`conformance.mjs`, `cache.test.mjs`,
`redis.test.mjs`, and the opt-in live suite `redis-live.mjs`),
the analytics modules and guides (`analytics/index.mjs`, `schema.mjs`,
`sinks.mjs`, `http.mjs`, `queue.mjs`, `redis.mjs`, `aws.mjs`, `postgres.mjs`, `ingress.mjs`, `posthog.mjs`,
`README.md`, `QUEUE.md`, `POSTHOG.md`) and their tests
(`analytics.test.mjs`, `http.test.mjs`, `queue.test.mjs`, `redis.test.mjs`, `aws.test.mjs`,
`postgres.test.mjs`, `ingress.test.mjs`, `posthog.test.mjs`), the unexported PostHog dashboard blueprint and its
tests (`analytics/posthog-dashboard.mjs`, `posthog-dashboard.test.mjs`), the SQS
consumer and its tests (`adapters/aws/consumer.mjs`, `consumer.test.mjs`), `adapters/cloudflare/verify.mjs`, the static action tests
(`adapters/static/actions.test.mjs`), the Vercel cache, prebuilt, overlay and
pilot verification files (`adapters/vercel/CACHE.md`, `PREBUILT-ACTIONS.md`, `agent-observation.test.mjs`, `cache.mjs`, `cache.test.mjs`, `contracts.mjs`,
`markdown-metrics.test.mjs`, `middleware.mjs`, `rewrites.mjs`, `overlay.mjs`, `overlay.test.mjs`, `prebuilt.mjs`, `prebuilt-bundle.mjs`,
`prebuilt-runtime.mjs`, `prebuilt.test.mjs`, `verify-pilot.mjs`,
`verify-pilot.test.mjs`) and action tests (`adapters/vercel/actions-dynamic.test.mjs`, `overlay-actions.test.mjs`,
`prebuilt-actions.test.mjs`), the self-hosted event collector
(`examples/analytics-collector/collector.mjs`, `README.md`), the Redis/Valkey queue tools
(`examples/analytics-queue/ingress.mjs`, `worker.mjs`, `redis-client.mjs`, `README.md`), the Postgres functions
(`examples/analytics-postgres/ingress-handler.mjs`, `forwarder.mjs`, `maintenance.mjs`, `schema.sql`, `roles.sql`,
`README.md`, and the opt-in live suite `postgres.live.mjs`), the PostHog dashboard command
(`examples/analytics-posthog/provision-dashboard.mjs`, `dashboard-template.json`, `queries.sql`, `README.md`),
the agent observation lab (`examples/agent-observation/README.md`, `schema.mjs`, `handler.mjs`, `server.mjs`,
`observation.test.mjs`), the copyable configured actions file
(`examples/configured-actions/actions.json`),
`integration/analytics-demo.mjs`, the integration suites (including the HTTP sink across every
adapter, `integration/analytics-http-adapters.test.mjs`, the collector,
`integration/analytics-collector.test.mjs`, the Redis/Valkey queue,
`integration/analytics-queue.test.mjs` and the opt-in live `integration/analytics-queue-redis.live.mjs`,
the AWS queue, `integration/aws-queue.test.mjs`, the overlay with Postgres and PostHog,
`integration/analytics-overlay-postgres-posthog.test.mjs`, direct PostHog delivery from Vercel builds,
`integration/analytics-vercel-posthog-direct.test.mjs`, the measuring tool,
`integration/measure.test.mjs`, `marque check --markdown`,
`integration/check-markdown.test.mjs`, agent observation on every adapter,
`integration/agent-observation.test.mjs`, the agent flags of `marque check`,
`integration/check-agents.test.mjs`, `marque audit`, `integration/audit.test.mjs`, `marque check --actions`,
`integration/check-configured-actions.test.mjs`, the action positions in short reads,
`integration/check-action-availability.test.mjs`, configured actions on every adapter,
`integration/configured-actions.test.mjs`, the [buyer handoff](../integration/ACTION_HANDOFF.md)
(`integration/action-handoff.test.mjs` and `integration/fixtures/action-handoff-site.mjs`),
the [offline stock rehearsal](../cli/REHEARSE.md) and `integration/rehearse.test.mjs`,
final answer checks (`integration/rehearse-answer.test.mjs`, `integration/answer-verification.test.mjs` and
`integration/fixtures/answer-{task.json,site.mjs,reader.mjs,evaluator.mjs}`),
[recorded sessions](../cli/REHEARSE.md#replay-recorded-sessions)
(`integration/rehearse-replay.test.mjs`, `integration/fixtures/handoff-task.json`
and `integration/fixtures/handoff-sessions.json`), [paired experiments](../cli/EXPERIMENT.md)
(`integration/experiment.test.mjs` and `integration/fixtures/experiment-{plan.json,control.mjs,candidate.mjs,site.mjs,runner.mjs}`),
action events in `marque report`,
`integration/report-actions.test.mjs`, and the import boundaries,
`integration/portability-boundaries.test.mjs`), both release scripts
(`scripts/release-source.mjs`, `scripts/release-package.mjs`), `CONTRIBUTING.md`, the
three logo files (`assets/marque-logo.svg`, `marque-logo-dark.svg`, `marque-mark.svg`) and the
eight `assets/hosts/` files (seven icons and their `README.md`). If any is missing, the
build fails before it creates or writes anything.

`npm run release:package` packs the files that the `package.json` `files` patterns select, the same
ones as `npm pack`. It requires every file listed under
[Install the npm tarball offline](#install-the-npm-tarball-offline) (`PACKAGE_REQUIRED_FILES` in
`scripts/release-package.mjs`) and every `exports` and `bin` target. It refuses:

- tests, development modules, examples, release tooling, any adapter file beyond the Vercel overlay's five modules and `PREBUILT-ACTIONS.md`,
  and any other file outside the package layout
- a symlink among the packed files or in the directories it walks
- any dependency in `package.json` or `package-lock.json`
- a `files` entry that is not an exact path or `<directory>/*.mjs` followed by its `!<directory>/*.test.mjs`

Both scripts take the same options. `npm run release:source -- --check` and
`npm run release:package -- --check` list the files and the archive digest
without writing anything. `--out <dir>` writes somewhere else, with these limits:

- never into `core/`, `cache/`, `analytics/`, `cli/`, `adapters/`, `integration/`, `examples/`, `assets/`, `scripts/`,
  `.github/`, `release/` itself or the repository root; an empty `--out=` is rejected
- a symlinked `--out` is refused, and so is a path whose existing ancestor is a
  symlink that resolves into one of those directories
- an existing symlink (or directory) at `marque-source-<version>.tar.gz`,
  `komodoinsure-marque-<version>.tgz` or their `.sha256` is refused and left untouched; the files are written through a fresh
  temp file and a rename, never through a link
- unrelated files already in `--out` are left untouched

Both scripts write their own POSIX USTAR/PAX stream (sorted paths under
`marque-source-<version>/` or `package/`, mtime `2026-01-01T00:00:00Z`, uid/gid 0, empty owner
names, mode `0755` for `cli/check.mjs`, `cli/audit.mjs`, `cli/report.mjs`, `cli/measure.mjs`,
`adapters/cloudflare/verify.mjs`, `adapters/static/access-log.mjs`,
`adapters/static/build.mjs`, `examples/analytics-collector/collector.mjs`,
`examples/analytics-queue/ingress.mjs`, `examples/analytics-queue/worker.mjs`,
`examples/analytics-posthog/provision-dashboard.mjs`,
`integration/analytics-demo.mjs`, `scripts/release-source.mjs` and `scripts/release-package.mjs`, `0644` otherwise)
instead of calling BSD or GNU `tar`, and normalize the gzip header (MTIME 0, OS 3).
What that guarantees:

- The uncompressed tar stream is byte-for-byte identical across runs, machines,
  macOS and Linux.
- Two `.tar.gz` or `.tgz` builds of the same tree produce the same SHA-256 on the same
  Node/zlib build. A different Node or zlib version can emit different DEFLATE
  bytes for the identical tar stream, so compare digests built with the same Node
  release (or compare `gunzip -c` output).

## Verify and run from a clean extract

```sh
cd release/dist
shasum -a 256 -c marque-source-0.6.2.tar.gz.sha256 komodoinsure-marque-0.6.2.tgz.sha256     # macOS
sha256sum -c marque-source-0.6.2.tar.gz.sha256 komodoinsure-marque-0.6.2.tgz.sha256         # Linux

mkdir -p /tmp/marque-check && tar -xzf marque-source-0.6.2.tar.gz -C /tmp/marque-check
cd /tmp/marque-check/marque-source-0.6.2
npm ci --offline --ignore-scripts --no-audit --no-fund
npm test
npm run demo
npm run demo:analytics
npm run verify:edge
node adapters/vercel/verify-pilot.mjs                 # in-process rehearsal, no network
node --test examples/agent-discovery/discovery.test.mjs
node examples/agent-discovery/transform-check.mjs
node --test examples/agent-observation/observation.test.mjs
./examples/analytics-queue/ingress.mjs --help          # needs no Redis and no redis package
./examples/analytics-queue/worker.mjs --help
node --test analytics/posthog-dashboard.test.mjs adapters/vercel/overlay.test.mjs   # also part of npm test
./examples/analytics-posthog/provision-dashboard.mjs --help   # needs no hog and no login
MARQUE_ANALYTICS_ENV=production node examples/analytics-postgres/maintenance.mjs schema-sql   # needs no Postgres and no pg package
npm run release:source -- --out /tmp/marque-rebuilt    # same SHA-256 on the same Node
npm run release:package -- --out /tmp/marque-rebuilt   # same SHA-256 on the same Node
```

Everything above runs offline on a current Node 22 or 24 patch release. Runtime modules support Node `>=22.0.0`.
The full test suite builds an AWS Lambda package, so it needs system `zip` and `unzip`. Some minimal Linux images omit `zip`. Bun is optional for the extra Worker test. Serving Marque needs no runtime npm dependencies.

To also try the configured-actions example, which is only in the source archive, first save an HTML copy of
your `/products` page as `products.html`. The archive does not include one. The check never calls the endpoint:

```sh
node cli/check.mjs check --file products.html --public --url https://example.com/products --actions examples/configured-actions/actions.json --expect-action GET:/api/availability --preview
```

Add `--markdown` to check the Markdown variant too.

`npm run test:cache:redis` and `npm run test:analytics:redis` are opt-in suites that start a real local
Redis or Valkey server. They stay outside `npm test` and CI. Set `MARQUE_REDIS_BIN` to the server binary
and `MARQUE_NODE_REDIS_MODULE` to an installed node-redis package.

## Install the npm tarball offline

```sh
mkdir site && cd site && npm init -y
npm install --offline --ignore-scripts --no-audit --no-fund /path/to/komodoinsure-marque-0.6.2.tgz
node -e 'import("@komodoinsure/marque").then((m) => console.log(Object.keys(m)))'
node -e 'import("@komodoinsure/marque/cache").then((m) => console.log(typeof m.createCompactHtmlCache))'     # function
node -e 'import("@komodoinsure/marque/cache/redis").then((m) => console.log(typeof m.createRedisCacheStore))' # function
node -e 'import("@komodoinsure/marque/analytics/http").then((m) => console.log(typeof m.createHttpSink))'   # function
node -e 'import("@komodoinsure/marque/analytics/queue").then((m) => console.log(typeof m.createQueueSink))' # function
node -e 'import("@komodoinsure/marque/analytics/redis").then((m) => console.log(typeof m.createRedisQueue))' # function
node -e 'import("@komodoinsure/marque/analytics/aws").then((m) => console.log(typeof m.createSqsQueue))'    # function
node -e 'import("@komodoinsure/marque/analytics/postgres").then((m) => console.log(typeof m.createPostgresQueue))' # function
node -e 'import("@komodoinsure/marque/analytics/ingress").then((m) => console.log(typeof m.createAnalyticsIngressHandler))' # function
node -e 'import("@komodoinsure/marque/analytics/posthog").then((m) => console.log(typeof m.createPostHogSink))' # function
node -e 'import("@komodoinsure/marque/vercel/overlay").then((m) => console.log(typeof m.overlayBuildOutput))' # function
npx marque --help
npx marque check --file page.html --public    # exit 0 pass, 1 blocked, 2 review, 3 bypass
# products.html: a saved HTML copy of your page. actions.json: copy the JSON example under
# "Configured actions" in node_modules/@komodoinsure/marque/README.md (examples are not in the npm tarball).
npx marque check --file products.html --public --url https://example.com/products --actions actions.json --expect-action GET:/api/availability --preview
npx marque audit --dir dist --public --emit-paths # the paths in a static build that pass
npx marque report events.jsonl               # summarize recorded events
npx marque measure --help                    # options for measuring a live URL
npx marque rehearse --help                   # grade a test site or a recorded session
npx marque experiment --demo                 # compare two versions on matched tasks
```

The tarball contains only `package.json`, `README.md`, `CONTRIBUTING.md`, `LICENSE`, `core/*.mjs`
(including `actions.mjs`, with `prepareActions` and `previewActions`, and `agents.mjs`),
`core/README.md`, `cache/*.mjs` (`index`, `policy`, `memory`, `front`, `redis`), `cache/README.md`,
`analytics/*.mjs` (`index`, `schema`, `sinks`, `http`, `queue`, `redis`, `aws`, `postgres`, `ingress`,
`posthog`), `analytics/README.md`,
`analytics/QUEUE.md`, `analytics/POSTHOG.md`, `cli/*.mjs`,
`cli/README.md`, `cli/MEASURE.md`, `cli/REHEARSE.md`, `cli/EXPERIMENT.md`,
`cli/example-plan.json`, `cli/example-pairs.json`, the five Vercel overlay modules (`adapters/vercel/overlay.mjs`,
`adapters/vercel/prebuilt-bundle.mjs`, `adapters/vercel/prebuilt-runtime.mjs`, `adapters/vercel/rewrites.mjs`,
`adapters/vercel/contracts.mjs`) and their guide `adapters/vercel/PREBUILT-ACTIONS.md`, and the Marque logos, host icons and icon credits, listed by exact name in
`package.json` (`assets/marque-logo.svg`, `assets/marque-logo-dark.svg`, `assets/marque-mark.svg`, `assets/hosts/README.md` and `aws.svg`, `caddy.svg`,
`cloudflare.svg`, `nextjs.svg`, `nginx.svg`, `nodejs.svg`, `vercel.svg`): no tests, store conformance or live-service harnesses, other adapter files, examples, integration suite or release
tooling. The only `bin` is `marque`; `cli/audit.mjs`, `cli/report.mjs` and `cli/measure.mjs` are packed as executables but are not `bin` entries. `import "@komodoinsure/marque"` and `import "@komodoinsure/marque/core"` load the Web-API-only core
and never import `cache/`, `analytics/` or `cli/`. `import "@komodoinsure/marque/cache"` loads the
optional compact-page cache and never imports `cache/redis.mjs`, `analytics/` or `cli/`.
`import "@komodoinsure/marque/cache/redis"` loads the Redis and Valkey store, which uses the client you pass in.
The store conformance suite `cache/conformance.mjs`, the live suite `cache/redis-live.mjs` and the PostHog
dashboard blueprint `analytics/posthog-dashboard.mjs`, which has no package export, are only in
the source archive.
`import "@komodoinsure/marque/analytics"` adds the optional event collector, and `createActionEvent` and
`createActionPublisher` for `marque.action.v1` events. It never imports `cache/` or
`cli/`, and neither imports nor re-exports the opt-in delivery modules:

- `@komodoinsure/marque/analytics/http`: the HTTP sink, `createHttpSink`
- `@komodoinsure/marque/analytics/queue`: the durable queue sink and worker, for any driver
- `@komodoinsure/marque/analytics/redis`: the Redis or Valkey Streams driver, which uses the client you pass in
- `@komodoinsure/marque/analytics/aws`: the SQS and SNS drivers and the SQS batch handler, with no AWS SDK dependency
- `@komodoinsure/marque/analytics/postgres`: the Postgres outbox and its scheduled forwarder, which use the client you pass in
- `@komodoinsure/marque/analytics/ingress`: the authenticated HTTP ingress, for Web and Node handlers
- `@komodoinsure/marque/analytics/posthog`: the PostHog sink, with no PostHog SDK dependency

`@komodoinsure/marque/vercel/overlay` is **build-only**. It is for a site's build script on Node 22 or later, and `@komodoinsure/marque`,
`@komodoinsure/marque/core`, `@komodoinsure/marque/cache*` and `@komodoinsure/marque/analytics*` never import it:

- `overlayBuildOutput` adds Marque to an existing Build Output API v3 folder, or takes it out again
- `buildNativeStaticOutput` builds that folder from a site's plain static files, with Marque added
- `findOutputStaticSource` finds the static file Vercel serves for a path

## Vendor and pin the package in a separate site repository

A site repository can carry the package file itself and install it without a registry.
Copy `komodoinsure-marque-0.6.2.tgz` and `komodoinsure-marque-0.6.2.tgz.sha256` from `release/dist/` into its `vendor/`
directory and verify them there:

```sh
cd vendor
shasum -a 256 -c komodoinsure-marque-0.6.2.tgz.sha256     # macOS
sha256sum -c komodoinsure-marque-0.6.2.tgz.sha256         # Linux
cd ..
```

Pin the file by path in the site's `package.json`:

```json
{
  "dependencies": {
    "@komodoinsure/marque": "file:./vendor/komodoinsure-marque-0.6.2.tgz"
  }
}
```

Install once to write `package-lock.json`. If the site has other dependencies, `--offline` needs them
in the npm cache already:

```sh
npm install --offline --ignore-scripts --no-audit --no-fund
```

Commit `package.json`, `package-lock.json` and both `vendor/` files. If the site's `.gitignore` covers
`*.tgz`, add the package with `git add -f`. Every later checkout and CI run then reproduces the install:

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
npx --no-install marque --help
```

The lockfile records the package's SHA-512, so `npm ci` fails with `EINTEGRITY` if the vendored file
changes. To upgrade, add the new version's two files, change the path in `package.json` and run
`npm install` again.

The pinned package has everything `@komodoinsure/marque/vercel/overlay` needs, so a Vercel site's build script can
[call it](../adapters/vercel/README.md#calling-it-from-a-build-script) with no Marque checkout.

### Upgrading from 0.6.0 to 0.6.2

Marque is now published to npm under the scoped package name `@komodoinsure/marque`.
Update imports from `"marque"` and `"marque/..."` to `"@komodoinsure/marque"` and
`"@komodoinsure/marque/..."`, and update any `node_modules/marque/...` paths to
`node_modules/@komodoinsure/marque/...`. The `marque` CLI binary name is unchanged.

For offline vendoring, replace `marque-0.6.0.tgz` with `komodoinsure-marque-0.6.2.tgz`
and its `.sha256`, update the dependency key to `"@komodoinsure/marque"`, and refresh
the lockfile.

### Upgrading from 0.5.0 to 0.6.0

Vendor `marque-0.6.0.tgz` with its checksum, update the dependency path above
and refresh the lockfile. Save the previous pair and lockfile for rollback.
Node 22 or newer is still required. Existing deployments need no configuration
or cache changes to run these comparisons offline.

- **Compare versions.** Try the [installed replay](../cli/EXPERIMENT.md)
  with `marque experiment --demo`. The source archive includes two test sites and
  a reader. Run `--dry-run` before connecting a reader that may incur charges.
- **Check the first summary.** Numeric `showBy` targets still work. When a
  target is `"first_delivery"`, the corresponding `byRequest` field in
  replay JSON contains that string. Consumers with a strict schema should
  also allow `summary.views[].shownEventually`, which includes on-time views.
- **Preserve lookups.** Use [`onActionText`](../core/README.md#keep-a-lookup-through-a-page-summary)
  to keep actions separate from a summary in your reader. This opt-in
  callback leaves the response and analytics schemas unchanged.

If you roll back, remove the new replay targets and any scripts expecting
the new command or callback before switching your lockfile back.

### Upgrading from 0.4.0 to 0.5.0

Replace the vendored tarball and checksum, change your dependency to
`file:./vendor/marque-0.5.0.tgz` and refresh the lockfile using the steps
above. Node 22 or newer is required. The core stays independent of the
host, model and analytics provider.

- **Read-only lookups.** [Configured actions](../README.md#optional-configured-actions)
  now appear as prose as well as forms. A full GET address with the permitted
  choices helps clients that summarize pages. On small pages, Marque shortens
  the wording before falling back to the path and complete field list.
  Rebuild static output and refresh stored variants for pages with actions.
  Recheck HTML and Markdown with your actual readers.
- **Page checks.** Review the [CLI guide](../cli/README.md) for directory
  audits, form omissions, early action visibility and questions to ask before
  letting a reader proceed to a transaction. Keep private pages and writes on
  your own site.
- **Buyer rehearsals.** Existing event-only tasks can keep their site and
  runner. Add answer rules, request targets or a read-only constraint as
  needed. To check recorded visits, try the [lost receipt](../cli/REHEARSE.md#try-a-lost-receipt)
  with the installed CLI. The source archive also includes the local shop,
  reader, grading fixtures and tests.
- **Rollback.** Keep the previous package, configuration and lockfile together.
  Before reverting, disable any newly enabled options, rebuild generated pages
  and refresh any caches serving changed pages. Use separate cache namespaces
  for sites with different configurations.

### Upgrading from 0.3.0 to 0.4.0

`0.4.0` adds two options, both off by default: `markdownByAccept`, which gives Markdown to other clients that ask
for it, and `observeAgents`, which counts agents beyond the three named readers. You can upgrade and change
nothing else.

**What stays the same with both options off**

- The three named readers, the pages they get and the events they produce, with the two exceptions below.
- `marque.response.v1` and `marque.metrics.v1`. Events recorded by `0.3.0` stay valid.
- No runtime dependencies, and the same five modules behind `marque/vercel/overlay`. The package also has their guide
  to actions, `adapters/vercel/PREBUILT-ACTIONS.md`.

**Forms in Markdown:** if you already serve Markdown, a page with forms that a reader can submit with a plain `GET`
request now ends with an [`## Actions` section](../core/README.md#actions-extractactions) that lists them. `0.3.0` left
these forms out. If the section makes the Markdown larger than the compact HTML, the reader gets the HTML.
`marque check --expect-action` checks that a form survives.

**Contradictory requests, on purpose:** a request that names a reader now gets the original page if its other headers
contradict that. `0.3.0` ignored these signs:

- navigation headers: `Sec-Fetch-User`, `Upgrade-Insecure-Requests`, `Sec-Purpose`, `Purpose`, or a `Sec-Fetch-Mode`,
  `Sec-Fetch-Dest` or `Sec-Fetch-Site` value that a programmatic `fetch()` would not send, such as `navigate` or `document`
- conflicting or malformed agent evidence: signature headers, the name of a browser agent, crawler or other fetcher,
  a malformed identity header, or trusted evidence that disproves the claim

An ordinary reader request is not affected. In `marque.response.v1`, a refused one has the reason `request_bypass`, which
`0.3.0` accepts. nginx and Caddy make these checks once you copy the new `nginx.conf` or `Caddyfile` rules.

**What is new in events.** With `observeAgents` on, `marque.response.v1` can carry an `agent` object
(`marque.agent.v1`) and `format`. It gets a `metrics` object only if you turn on `metrics` too. Other agents get
`marque.agent_observation.v1`. Reader totals and compact share do not include the new events.
Optional `marque.action.v1` events record the lifecycle of configured actions: they are separate from `marque.response.v1`
and `marque.agent_observation.v1`, do not change reader totals or compact share, and stay off by default.

**What `markdownByAccept` does not exclude.** It keeps the original page for page navigations, browser agents and the
[crawlers Marque lists](../integration/ADAPTER_ROUTES.md#listed-crawlers). A crawler that is not listed can get Markdown
if it asks for it, and so can a client with a browser-like `User-Agent` and no navigation headers.

**To upgrade a site,** put `marque-0.4.0.tgz` and its `.sha256` in `vendor/`, change the path in `package.json`
from `marque-0.3.0.tgz`, run `npm install` as above, and commit the result.

**To turn on `observeAgents` or action events,** first upgrade everything that reads the events: collectors, queue
workers, ingress endpoints, forwarders and `marque report`. `0.3.0` rejects the `agent` object and both new events.
Then see how to turn on [`observeAgents` for each host](../integration/ADAPTER_ROUTES.md#agent-observation-observeagents-true)
or [action events](../integration/ADAPTER_ROUTES.md#action-lifecycle-analytics-marqueactionv1), which
[some destinations do not take](../analytics/README.md#where-action-events-go) even after the upgrade.

**To go back,** remove the new options, let any queue or outbox drain, then pin `marque-0.3.0.tgz` again and rebuild.

### Upgrading from 0.2.0 to 0.3.0

`0.3.0` only adds to `0.2.0`: direct PostHog delivery from Vercel static and overlay builds, and clearer
names on the PostHog dashboard. You can upgrade and change nothing else.

**What stays the same**

- The event schemas, `marque.response.v1` and `marque.metrics.v1`. Collectors, queues and outboxes on `0.2.0`
  accept events from `0.3.0`, and the other way round.
- No runtime dependencies, and the same five files behind `marque/vercel/overlay`.
- Vercel builds with analytics off, with JSON lines only, or with HTTP delivery, including to a durable
  outbox. For the same pages and options, the generated Edge function is byte for byte the same.

**To upgrade a site,** put `marque-0.3.0.tgz` and its `.sha256` in `vendor/`, change the path in `package.json`
from `marque-0.2.0.tgz`, run `npm install` as above, and commit the result. Your analytics keep working as they are.

**To send to PostHog directly,** opt in with `--analytics-posthog` or `analyticsPostHog`. If you use an outbox
today, do not only swap the flags: follow
[the steps to cut over and drain it](../adapters/vercel/README.md#move-from-a-postgres-or-supabase-outbox), so that
no visit is counted twice or left behind.

**To upgrade the PostHog dashboard,** run
[`provision-dashboard.mjs`](../examples/analytics-posthog/README.md#upgrade-an-earlier-dashboard) from the `0.3.0`
source. It renames the panels of a `0.1` or `0.2.0` dashboard in place, and `--no-worker-health` suits direct
delivery. Do not run an older copy of it afterwards.

**To go back,** pin `marque-0.2.0.tgz` again and rebuild. First remove `--analytics-posthog` and the `--posthog-*`
flags, or the `analyticsPostHog` option. `0.2.0` does not know them.

### License and notices

Marque is licensed under `AGPL-3.0-only`. The package includes the full text in `LICENSE` and the host
icon credits in `assets/hosts/README.md`. The matching source is
`marque-source-0.6.2.tar.gz` with its `.sha256`, built from the same tree by
`npm run release:source`. Keep it with the package it matches.

## What the source archive contains

The archive is an explicit allowlist read from the working tree (see `CURATED_DIRS`
in `scripts/release-source.mjs`), not `git archive`, so approved files that are not
committed yet are included and nothing else is:

- root: `LICENSE`, `README.md`, `CONTRIBUTING.md`, `package.json`, `package-lock.json`, `.gitignore`
- `core/` (runtime, including `actions.mjs` and `agents.mjs`, tests, including `actions.test.mjs`, `declared-actions.test.mjs` and `agents.test.mjs`, `scripts/run-tests.mjs`), `cache/` (portable cache modules,
  the Redis and Valkey store `redis.mjs`, the store conformance suite `conformance.mjs`, tests, the opt-in
  live suite `redis-live.mjs`, and `README.md`), `analytics/` (runtime, including
  `postgres.mjs`, `ingress.mjs` and `posthog.mjs`, the source-only dashboard blueprint
  `posthog-dashboard.mjs`, tests including `posthog-dashboard.test.mjs`, `README.md`, `QUEUE.md` and `POSTHOG.md`), `cli/`
- `adapters/aws/`, `adapters/cloudflare/`, `adapters/static/`, `adapters/vercel/`
  (sources, including the SQS consumer `adapters/aws/consumer.mjs` and `consumer.test.mjs`, and the Vercel
  overlay `overlay.mjs`, `prebuilt-bundle.mjs` and `rewrites.mjs`, tests including `overlay.test.mjs`,
  `agent-observation.test.mjs`, `adapters/static/actions.test.mjs`, `actions-dynamic.test.mjs`,
  `overlay-actions.test.mjs` and `prebuilt-actions.test.mjs`, docs including `adapters/vercel/PREBUILT-ACTIONS.md`, and config templates)
- `integration/`, including `analytics-queue.test.mjs`, the opt-in live suite
  `analytics-queue-redis.live.mjs`, `aws-queue.test.mjs`, `analytics-overlay-postgres-posthog.test.mjs`,
  `analytics-vercel-posthog-direct.test.mjs`, `agent-observation.test.mjs`, `check-agents.test.mjs`,
  `check-configured-actions.test.mjs`, `check-action-availability.test.mjs`, `configured-actions.test.mjs`,
  `ACTION_HANDOFF.md`, `action-handoff.test.mjs`, `fixtures/action-handoff-site.mjs`, `rehearse.test.mjs`,
  `fixtures/stock-site.mjs`, `fixtures/stock-task.json`, `fixtures/text-reader.mjs`,
  `rehearse-answer.test.mjs`, `answer-verification.test.mjs`, `rehearse-replay.test.mjs`,
  `fixtures/handoff-task.json`, `fixtures/handoff-sessions.json`,
  `experiment.test.mjs`, `fixtures/experiment-{plan.json,control.mjs,candidate.mjs,site.mjs,runner.mjs}`,
  `fixtures/answer-{task.json,site.mjs,reader.mjs,evaluator.mjs}` and `report-actions.test.mjs`
- `examples/agent-discovery/` and `examples/agent-discovery/browser/`
- `examples/agent-observation/`: only `README.md`, `schema.mjs`, `handler.mjs`, `server.mjs` and
  `observation.test.mjs`, by exact name. Trial outputs, manifests and logs never ship
- `examples/configured-actions/`: only `actions.json`, by exact name. It is a config example to copy, with no server or scripts
- `examples/analytics-collector/`: only `collector.mjs` and its `README.md`, by exact name
- `examples/analytics-queue/`: only `ingress.mjs`, `worker.mjs`, `redis-client.mjs` and their `README.md`, by exact name
- `examples/analytics-postgres/`: only `README.md`, `forwarder.mjs`, `ingress-handler.mjs`, `maintenance.mjs`,
  `postgres.live.mjs`, `roles.sql` and `schema.sql`, by exact name
- `examples/analytics-posthog/`: only `README.md`, `dashboard-template.json`, `provision-dashboard.mjs`
  (mode `0755`) and `queries.sql`, by exact name
- `assets/` and `assets/hosts/`: the same three logo files and eight host files as the npm tarball, by exact name
- `scripts/release-source.mjs`, `scripts/release-package.mjs`, `release/README.md`, `.github/workflows/ci.yml`

Never included: `.git`, `node_modules`, any `dist/`, `coverage/`, `data/`, `state/`, `appendonlydir/`,
`tmp/`, `temp/`, `scratch/` or `.cache/` directory, pilot outputs under `results/`, `adapters/aws/parameters.json`, `.env*`, `*.tgz`, `*.zip`, `*.log`,
stored events and databases (`*.jsonl`, `*.ndjson`, `*.sqlite`, `*.db`), Redis/Valkey persistence files (`*.rdb`, `*.aof`),
`.DS_Store`, key material, other `examples/` prototypes, any other
file under `assets/`, `.github/pull_request_template.md`, `.github/workflows/publish.yml`, and any untracked file
outside the allowlist. A symlink that would be released fails the build. Both scripts
also fail closed if `package.json` is not `AGPL-3.0-only`, if `package-lock.json`
disagrees on the version, or if `LICENSE` is not the AGPL v3 text. `release:package`
also refuses `"private": true` or a missing `"publishConfig": { "access": "public" }`.

## Release checklist

1. Bump `version` in `package.json` and run `npm install --package-lock-only --offline`.
2. `npm test` and the extract-and-verify commands above pass on a current Node 22 patch release.
3. `npm run release:source` and `npm run release:package`, each run twice (same Node), give the same SHA-256.
4. Merge the version bump to `main` (or push a matching `v<version>` tag) to trigger `.github/workflows/publish.yml` (npm Trusted Publishing with OIDC provenance; skips automatically if the version is already on npm), or run `npm publish --dry-run --ignore-scripts --access public` locally to inspect before publishing. Hand over `marque-source-<version>.tar.gz`, `komodoinsure-marque-<version>.tgz` and their `.sha256` files together for offline operators.
