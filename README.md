# Marque

Marque serves a smaller HTML copy of selected public pages to AI assistants, while browsers, hosted browsers, and search or training crawlers get the original at the same URL. The core optimizer has no dependencies and makes no network calls. The CLI (Node 22+) fetches the URL it checks, and dynamic adapters fetch pages from your site origin.

## Check

From a source checkout or archive, check the Kestrel fixture. `--public` simulates a public HTTP header on a local file, not a live server.

```sh
PAGE=$(mktemp)
node -e 'import("./integration/site/pages.mjs").then(m=>process.stdout.write(m.PRICING_HTML))' > "$PAGE"
node cli/check.mjs check --file "$PAGE" --public --url https://kestrel.example/pricing \
  --expect-text '$49/seat/mo' --expect-text 'Team and above' --expect-link /guides/migration
rm -f "$PAGE"
```

It passes, cutting 1,716 bytes to 1,181 and keeping prices, the rule that SSO requires Team or above, the `/guides/migration` link, canonical tag, and JSON-LD. `npm run demo` runs the full demo.

Then check your live page. Tarball installs use `npx marque check` ([cli/README.md](cli/README.md)).

```sh
node cli/check.mjs check https://example.com/pricing --expect-text '$49/seat/mo' --expect-form GET:/quote
```

## Rules

- Marque rewrites only exact enrolled paths on anonymous query-free `GET`s of public HTTP 200 HTML.
- It matches `ChatGPT-User`, `Claude-User`, and `Perplexity-User`, unverified hints granting no access and saying nothing about JavaScript ([core/README.md](core/README.md#user-agents)). Enroll only public pages.
- It strips ordinary scripts, styles, stylesheet and preload links, and comments but keeps text, tables, links, forms, canonical tags, and JSON-LD.
- It runs no JavaScript or CSS and falls back on recognized app shells and unfinished React Suspense, but client-injected facts, script-registered actions, and CSS-hidden tiers can break or expose old prices. Check each page ([core/README.md](core/README.md#checking-a-page-before-enrolling)) and skip doubtful ones.
- Rewrites set `Cache-Control` to `private, no-store` and add `User-Agent` to `Vary` so compliant shared caches skip them, though CDN overrides may not.

## Packaging

Marque `0.1.0` is a private source release under `AGPL-3.0-only` ([LICENSE](LICENSE)). Its unpublished `npm pack` tarball holds only the core and `marque` CLI. A source checkout or source archive adds the AWS Lambda, Cloudflare Workers, Vercel, and static adapters under `adapters/`, compared in `integration/ADAPTER_ROUTES.md`. Build the source archive with `npm run release:source` and follow `release/README.md` to verify and unpack it.

## Rollout

`npm run verify:edge` simulates the Worker offline, not the CDN. On staging, run phases `before`, `on`, and `rollback`. Other adapters need their own checks.

```sh
node adapters/cloudflare/verify.mjs --base-url https://staging.example --phase on --path /pricing --excluded-path /app
```

To roll back, drop enrolled paths and redeploy, or set `MARQUE_PATHS = "off"` (not empty) on Cloudflare. Alternate browser and reader `GET`s to confirm origin HTML and headers, and purge any CDN-cached variant.
