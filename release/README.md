# Releasing Marque

Marque `0.1.0` is a **private, self-hosted source release** under `AGPL-3.0-only`.
`package.json` stays `"private": true`: nothing is published to the public npm
registry. Operators get two local artifacts and run them offline.

| Artifact | Command | Output | Use |
| --- | --- | --- | --- |
| Curated source archive | `npm run release:source` | `release/dist/marque-source-0.1.0.tar.gz` and `.tar.gz.sha256` | The full self-hosted tree: core, cache, analytics, CLI, adapters, integration suite, agent-discovery example, contributing guide, host icons, CI |
| Core + cache + analytics + CLI npm tarball | `npm pack` | `marque-0.1.0.tgz` | Offline `npm install` into a site project, then `npx marque check` or `npx marque report` |

Both are built from the working tree with no network access, no dependencies and no
credentials. `release/dist/` and `*.tgz` are git-ignored.

## Build

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
npm test
npm run release:source            # fails closed, writing nothing, if any curated file is missing
npm pack                          # marque-0.1.0.tgz in the current directory
```

Every curated file is required, including the whole CLI (`cli/check.mjs`,
`report.mjs`, `analyze.mjs`, `format.mjs`, `headers.mjs`, `transport.mjs`, `README.md`),
the portable cache and its guide (`cache/index.mjs`, `policy.mjs`, `memory.mjs`, `front.mjs`, `redis.mjs`,
`README.md`) with its store conformance suite and tests (`conformance.mjs`, `cache.test.mjs`,
`redis.test.mjs`, and the opt-in live suite `redis-live.mjs`),
the analytics modules and guides (`analytics/index.mjs`, `schema.mjs`,
`sinks.mjs`, `http.mjs`, `queue.mjs`, `redis.mjs`, `aws.mjs`, `README.md`, `QUEUE.md`) and their tests
(`analytics.test.mjs`, `http.test.mjs`, `queue.test.mjs`, `redis.test.mjs`, `aws.test.mjs`), the SQS
consumer and its tests (`adapters/aws/consumer.mjs`, `consumer.test.mjs`), `adapters/cloudflare/verify.mjs`, the Vercel cache, prebuilt and
pilot verification files (`adapters/vercel/CACHE.md`, `cache.mjs`, `cache.test.mjs`, `contracts.mjs`,
`middleware.mjs`, `prebuilt.mjs`, `prebuilt-runtime.mjs`, `prebuilt.test.mjs`, `verify-pilot.mjs`,
`verify-pilot.test.mjs`), the self-hosted event collector
(`examples/analytics-collector/collector.mjs`, `README.md`), the Redis/Valkey queue tools
(`examples/analytics-queue/ingress.mjs`, `worker.mjs`, `redis-client.mjs`, `README.md`),
`integration/analytics-demo.mjs`, the integration suites (including the HTTP sink across every
adapter, `integration/analytics-http-adapters.test.mjs`, the collector,
`integration/analytics-collector.test.mjs`, the Redis/Valkey queue,
`integration/analytics-queue.test.mjs` and the opt-in live `integration/analytics-queue-redis.live.mjs`,
the AWS queue, `integration/aws-queue.test.mjs`, and the import boundaries,
`integration/portability-boundaries.test.mjs`), `CONTRIBUTING.md` and the
eight `assets/hosts/` files (seven icons and their `README.md`). If any is missing the
build fails before it creates or writes anything. There is no "incomplete" mode.

`npm run release:source -- --check` lists the curated files and the archive digest
without writing anything. `--out <dir>` writes somewhere else, with these limits:

- never into `core/`, `cache/`, `analytics/`, `cli/`, `adapters/`, `integration/`, `examples/`, `assets/`, `scripts/`,
  `.github/`, `release/` itself or the repository root; an empty `--out=` is rejected
- a symlinked `--out` is refused, and so is a path whose existing ancestor is a
  symlink that resolves into one of those directories
- an existing symlink (or directory) at `marque-source-<version>.tar.gz` or its
  `.sha256` is refused and left untouched; the files are written through a fresh
  temp file and a rename, never through a link
- unrelated files already in `--out` are left untouched

The script writes its own POSIX USTAR/PAX stream (sorted paths under
`marque-source-<version>/`, mtime `2026-01-01T00:00:00Z`, uid/gid 0, empty owner
names, mode `0755` for `cli/check.mjs`, `cli/report.mjs`,
`adapters/cloudflare/verify.mjs`, `adapters/static/access-log.mjs`,
`adapters/static/build.mjs`, `examples/analytics-collector/collector.mjs`,
`examples/analytics-queue/ingress.mjs`, `examples/analytics-queue/worker.mjs`,
`integration/analytics-demo.mjs` and `scripts/release-source.mjs`, `0644` otherwise)
instead of calling BSD or GNU `tar`, and normalizes the gzip header (MTIME 0, OS 3).
What that guarantees:

- The uncompressed tar stream is byte-for-byte identical across runs, machines,
  macOS and Linux.
- Two `.tar.gz` builds of the same tree produce the same SHA-256 on the same
  Node/zlib build. A different Node or zlib version can emit different DEFLATE
  bytes for the identical tar stream, so compare digests built with the same Node
  release (or compare `gunzip -c` output).

## Verify and run from a clean extract

```sh
cd release/dist
shasum -a 256 -c marque-source-0.1.0.tar.gz.sha256     # macOS
sha256sum -c marque-source-0.1.0.tar.gz.sha256         # Linux

mkdir -p /tmp/marque-check && tar -xzf marque-source-0.1.0.tar.gz -C /tmp/marque-check
cd /tmp/marque-check/marque-source-0.1.0
npm ci --offline --ignore-scripts --no-audit --no-fund
npm test
npm run demo
npm run demo:analytics
npm run verify:edge
node adapters/vercel/verify-pilot.mjs                 # in-process rehearsal, no network
node --test examples/agent-discovery/discovery.test.mjs
node examples/agent-discovery/transform-check.mjs
./examples/analytics-queue/ingress.mjs --help          # needs no Redis and no redis package
./examples/analytics-queue/worker.mjs --help
npm run release:source -- --out /tmp/marque-rebuilt    # same SHA-256 on the same Node
```

Everything above runs offline on a current Node 22 or 24 patch release. Runtime modules support Node `>=22.0.0`.
The full test suite builds an AWS Lambda package, so it needs system `zip` and `unzip`. Some minimal Linux images omit `zip`. Bun is optional for the extra Worker test. Serving Marque needs no runtime npm dependencies.

`npm run test:cache:redis` and `npm run test:analytics:redis` are opt-in suites that start a real local
Redis or Valkey server. They stay outside `npm test` and CI. Set `MARQUE_REDIS_BIN` to the server binary
and `MARQUE_NODE_REDIS_MODULE` to an installed node-redis package.

## Install the npm tarball offline

```sh
mkdir site && cd site && npm init -y
npm install --offline --ignore-scripts --no-audit --no-fund /path/to/marque-0.1.0.tgz
node -e 'import("marque").then((m) => console.log(Object.keys(m)))'
node -e 'import("marque/cache").then((m) => console.log(typeof m.createCompactHtmlCache))'     # function
node -e 'import("marque/cache/redis").then((m) => console.log(typeof m.createRedisCacheStore))' # function
node -e 'import("marque/analytics/http").then((m) => console.log(typeof m.createHttpSink))'   # function
node -e 'import("marque/analytics/queue").then((m) => console.log(typeof m.createQueueSink))' # function
node -e 'import("marque/analytics/redis").then((m) => console.log(typeof m.createRedisQueue))' # function
node -e 'import("marque/analytics/aws").then((m) => console.log(typeof m.createSqsQueue))'    # function
npx marque --help
npx marque check --file page.html --public    # exit 0 pass, 1 blocked, 2 review, 3 bypass
npx marque report events.jsonl               # summarize marque.response.v1 events
```

The tarball contains only `package.json`, `README.md`, `CONTRIBUTING.md`, `LICENSE`, `core/*.mjs`,
`core/README.md`, `cache/*.mjs` (`index`, `policy`, `memory`, `front`, `redis`), `cache/README.md`,
`analytics/*.mjs`, `analytics/README.md`,
`analytics/QUEUE.md`, `cli/*.mjs`,
`cli/README.md`, and the host icons and their credits, listed by exact name in
`package.json` (`assets/hosts/README.md` and `aws.svg`, `caddy.svg`,
`cloudflare.svg`, `nextjs.svg`, `nginx.svg`, `nodejs.svg`, `vercel.svg`): no tests, store conformance or live-service harnesses, adapters, examples, integration suite or release
tooling. `import "marque"` and `import "marque/core"` load the Web-API-only core
and never import `cache/`, `analytics/` or `cli/`. `import "marque/cache"` loads the
optional compact-page cache and never imports `cache/redis.mjs`, `analytics/` or `cli/`.
`import "marque/cache/redis"` loads the Redis and Valkey store, which uses the client you pass in.
The store conformance suite `cache/conformance.mjs` and the live suite `cache/redis-live.mjs` are only in
the source archive.
`import "marque/analytics"` adds the optional event collector. It never imports `cache/` or
`cli/`, and neither imports nor re-exports the opt-in delivery modules:

- `marque/analytics/http`: the HTTP sink, `createHttpSink`
- `marque/analytics/queue`: the durable queue sink and worker, for any driver
- `marque/analytics/redis`: the Redis or Valkey Streams driver, which uses the client you pass in
- `marque/analytics/aws`: the SQS and SNS drivers and the SQS batch handler, with no AWS SDK dependency

## What the source archive contains

The archive is an explicit allowlist read from the working tree (see `CURATED_DIRS`
in `scripts/release-source.mjs`), not `git archive`, so approved files that are not
committed yet are included and nothing else is:

- root: `LICENSE`, `README.md`, `CONTRIBUTING.md`, `package.json`, `package-lock.json`, `.gitignore`
- `core/` (runtime, tests, `scripts/run-tests.mjs`), `cache/` (portable cache modules,
  the Redis and Valkey store `redis.mjs`, the store conformance suite `conformance.mjs`, tests, the opt-in
  live suite `redis-live.mjs`, and `README.md`), `analytics/` (runtime, tests, `README.md` and `QUEUE.md`), `cli/`
- `adapters/aws/`, `adapters/cloudflare/`, `adapters/static/`, `adapters/vercel/`
  (sources, including the SQS consumer `adapters/aws/consumer.mjs` and `consumer.test.mjs`, tests, docs and config templates)
- `integration/`, including `analytics-queue.test.mjs`, the opt-in live suite
  `analytics-queue-redis.live.mjs`, and `aws-queue.test.mjs`
- `examples/agent-discovery/` and `examples/agent-discovery/browser/`
- `examples/analytics-collector/`: only `collector.mjs` and its `README.md`, by exact name
- `examples/analytics-queue/`: only `ingress.mjs`, `worker.mjs`, `redis-client.mjs` and their `README.md`, by exact name
- `assets/hosts/`: the same eight files as the npm tarball, by exact name
- `scripts/release-source.mjs`, `release/README.md`, `.github/workflows/ci.yml`

Never included: `.git`, `node_modules`, any `dist/`, `coverage/`, `data/`, `state/`, `appendonlydir/`,
`tmp/`, `temp/`, `scratch/` or `.cache/` directory, pilot outputs under `results/`, `adapters/aws/parameters.json`, `.env*`, `*.tgz`, `*.zip`, `*.log`,
stored events and databases (`*.jsonl`, `*.ndjson`, `*.sqlite`, `*.db`), Redis/Valkey persistence files (`*.rdb`, `*.aof`),
`.DS_Store`, key material, other `examples/` prototypes, any other
file under `assets/`, `.github/pull_request_template.md`, and any untracked file
outside the allowlist. A symlink that would be released fails the build. The script
also fails closed if `package.json` is not `AGPL-3.0-only` and `private`, if
`package-lock.json` disagrees on the version, or if `LICENSE` is not the AGPL v3 text.

## Release checklist

1. Bump `version` in `package.json` and run `npm install --package-lock-only --offline`.
2. `npm test` and the extract-and-verify commands above pass on a current Node 22 patch release.
3. `npm run release:source` twice (same Node) gives the same SHA-256.
4. Hand over the `.tar.gz`, its `.sha256` and, if wanted, `marque-<version>.tgz`.
   Do not run `npm publish`.
