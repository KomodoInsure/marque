# Contributing to Marque

## The founding principle

Operators own the whole serving path. Marque has to serve public pages on infrastructure they control, with no Marque account, control plane, database, required CDN or WAF, or telemetry.

Hosting and analytics are separate choices. An operator can change either one and leave the other exactly as it is.

## Where code belongs

`core/` decides which requests and responses are eligible and rewrites the HTML. It runs offline on standard Web APIs such as `Request`, `Response` and `ReadableStream`, with no dependencies, `node:*` imports, network calls or telemetry.

`adapters/` connects each kind of host to core. An adapter owns routing, shared-cache isolation and the translation to and from the provider's request format. Eligibility and rewriting logic for every adapter stays in the `core/` modules, which include `core/index.mjs` and the internal helpers alongside it.

`analytics/` records which version of a page each reader was served. It stays off until an operator configures a destination, and they can replace that destination at any time. If it throws, rejects or never answers, the page is served exactly as before.

## Adding an adapter

Put the adapter's JavaScript entrypoint directly inside `adapters/<name>/` and register it in `buildAdapters()` in `integration/analytics-adapters.test.mjs`. The suite finds adapters by that layout and fails until each one is registered. Registration runs yours through every portability and analytics check in the file.

Every adapter follows this checklist.

- Route the exact enrolled paths only.
- Pass browsers, crawlers, non-`GET` requests, query strings, unsafe headers and ineligible responses through unchanged.
- Send compact pages with `Cache-Control: private, no-store` and `User-Agent` in `Vary`, so shared caches store only the original.
- Create analytics with `createAnalyticsCollector`, off by default. Pass `waitUntil` along when the host has one, and skip internal subrequests.
- Add the name to `EVENT_ADAPTERS` in `analytics/schema.mjs`, or its events will be labeled `custom`.
- Run `registerAcceptanceSuite` from `integration/acceptance/harness.mjs` in the adapter's own tests if it takes a Web `Request`.
- Add the directory to `CURATED_DIRS` in `scripts/release-source.mjs` so releases include it.

Document setup, caveats and rollback in the adapter's README, and its routes and cache behavior in `integration/ADAPTER_ROUTES.md`.

## Adding an analytics destination

Every destination starts from the `marque.response.v1` event in `analytics/schema.mjs` and stores it in the form that suits the host.

- Callbacks and JSON lines receive the flat event directly.
- Host-native bindings map its fields into their own columns. For Cloudflare Workers Analytics Engine, `toAnalyticsEngineDataPoint` produces ordered index, blob and double columns, and the dataset supplies the timestamp.
- nginx and Caddy write their own log lines, which `adapters/static/access-log.mjs` normalizes to `marque.response.v1`.

Keep the destination opt-in, and contain its failures, including promises that reject or never settle. Return quickly and leave remote work pending, because the response never waits for it.

Send only the fields in the schema. URLs, query strings, raw `User-Agent` values, cookies, IP addresses, page content and error messages stay out. Reports calculate compact share as `compact / (compact + original)` and count errors separately, so keep the three results distinct.

## What the tests prove

`npm test` runs offline on Node 22 or newer. It covers eligibility, rewriting, adapter routing, modeled cache isolation, and identical responses when a destination is swapped or fails.

Live CDN caching, WAF and RUM injection, cloud IAM permissions and hosted SQL queries need a check on a real deployment. In hosting guides, say which behavior you verified live and which you only simulated offline.

| Command | What it checks |
| --- | --- |
| `npm test` | The full offline suite |
| `node --test core/portability.test.mjs analytics/analytics.test.mjs integration/analytics-adapters.test.mjs` | Portability and analytics independence |
| `npm run verify:edge` | Cloudflare caching, bypasses and rollback, simulated offline |
| `node adapters/cloudflare/verify.mjs --base-url https://staging.example --phase before` | A Cloudflare staging site before you turn Marque on |
