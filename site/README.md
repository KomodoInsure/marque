# The Marque site

This is Marque's own website: an overview, a playground, a setup configurator and a demo pricing page. It runs from the checkout with no dependencies and no build step, and its pages are served through Marque, so you can request the compact versions.

## Run it

Node.js 22 or later, from the root of a checkout:

```sh
node site/server.mjs          # http://127.0.0.1:4173
node --test site/site.test.mjs
```

The server reads the pages once, so restart it after an edit. `HOST`, `PORT` and `SITE_ORIGIN` set where it listens and its public address. `SITE_ORIGIN` is required unless `HOST` is a loopback address, and the server refuses to start with anything but an exact origin. `VERBOSE=1` logs the reason for every original it sends.

| Path | What it is | Through Marque |
| --- | --- | --- |
| `/` | What Marque does, what it removes, the choices and the limits | Yes |
| `/playground` | Runs `core/` in the browser on five samples or on HTML you paste | No |
| `/setup` | Files, commands and limits for a host, format (Markdown by default where supported), actions and analytics sink | Yes |
| `/pricing-demo` | A pricing page for Kestrel, a fictional product | Yes |
| `/api/plan-estimate` | The read-only `GET` endpoint in [`actions.json`](actions.json) | |

## Ask it as an assistant

```sh
curl http://127.0.0.1:4173/pricing-demo                                     # the original
curl http://127.0.0.1:4173/pricing-demo -H 'User-Agent: Claude-User/1.0'    # compact HTML
curl http://127.0.0.1:4173/pricing-demo -H 'User-Agent: Claude-User/1.0' -H 'Accept: text/markdown'
curl 'http://127.0.0.1:4173/api/plan-estimate?plan=team&seats=10'
```

`markdown`, `markdownForReaders`, and `markdownByAccept` are on, so `ChatGPT-User`, `Claude-User`, and `Perplexity-User` receive Markdown directly (unless they send `Accept: text/markdown;q=0`, in which case they get compact HTML). `/` and `/pricing-demo` also carry the configured action. `/setup` has none, because pricing Kestrel has nothing to do with it. Analytics is off locally and can be enabled on Vercel builds with `--analytics-posthog`. The enrolled paths are in `lib/render.mjs`, and `app.mjs` passes them to `optimize()`.

## Deploy it

Give every build and server the site's exact public origin. It goes into canonical links and into the address of the action, and it is never taken from a request. The site must be at the root of its host.

**Node.js.** `SITE_ORIGIN=https://marque.example HOST=0.0.0.0 PORT=8080 node site/server.mjs`, behind your own TLS. It needs `site/`, `core/`, `cli/analyze.mjs` and `assets/hosts/`.

**Cloudflare Workers.** [`worker.mjs`](worker.mjs) runs the same handler over the built files.

```sh
node site/build.mjs --site-origin https://marque.example
cd site && npx wrangler deploy
```

That answers on the Worker's `workers.dev` address. For the site's own domain, first uncomment `routes` in [`wrangler.toml`](wrangler.toml) and put in the host from `--site-origin`. Its zone must be in the same Cloudflare account.

**Vercel.** The build writes a finished Build Output API folder and adds Marque with [`adapters/vercel/overlay.mjs`](../adapters/vercel/overlay.mjs). The overlay refuses to write inside a Marque checkout, so name a folder outside this one.

```sh
node site/build.mjs --site-origin https://marque.example --vercel --out-dir ../marque-site
cd ../marque-site/vercel
vercel link
vercel domains add marque.example marque-site
vercel deploy --prebuilt --prod
```

`vercel link` picks the project, here called `marque-site`, and `vercel domains add` gives it the host from `--site-origin`: the pages and the action name that host, whatever address they are served at. Without `--prod`, the deployment is a preview and the domain keeps its old deployment.

In this repository, [`.github/workflows/deploy-site.yml`](../.github/workflows/deploy-site.yml) automates the Vercel prebuilt deployment on every push to `main` (and via manual dispatch) using the `SITE_ORIGIN` repository variable and the `VERCEL_TOKEN`, `VERCEL_ORG_ID` and `VERCEL_PROJECT_ID` repository secrets.

To enable live PostHog telemetry (`marque.response.v1`, `observeAgents`, `metrics`, and `marque.action.v1` `exposure`/`invocation`/`outcome` events for `/api/plan-estimate`) on Vercel deployments:

1. Add `POSTHOG_PROJECT_TOKEN` (your PostHog `phc_...` project token) as a Production environment variable in the Vercel project. The build never reads the token.
2. Set the `POSTHOG_SITE_ID` repository variable in GitHub (e.g. `komodo-marque.vercel.app`), plus optional `POSTHOG_HOST` (`us` or `eu`, default `us`) and `POSTHOG_TOKEN_ENV` (default `POSTHOG_PROJECT_TOKEN`).
3. Optionally provision the dashboard with `node examples/analytics-posthog/provision-dashboard.mjs`.

**A plain file host.** `site/dist/public` works for browsers, with `/playground` mapped to `playground.html` and `.mjs` sent as JavaScript. Use this for previews only. It serves no compact copies and has no `/api/plan-estimate`, so what the home page says about itself wouldn't be true.

The tests run the Node.js server, the Worker over a stand-in for its asset binding, and the Vercel build. Run `node cli/check.mjs measure <url>` against any deployment to verify its live responses.

## Files

```
app.mjs          the site as one Web handler; calls core.optimize()
server.mjs       Node.js server        worker.mjs, wrangler.toml   Cloudflare Worker
build.mjs        static files and the Vercel output
origin.mjs       checks the public origin, for the server and the build
files.mjs        reads pages and assets from the checkout
actions.json     the configured action
*.html           page templates with {{slots}}, filled by lib/render.mjs
lib/             shared by the server, the pages and the tests; Web APIs only
js/, styles/     the pages' own scripts and styles
assets/          the mark, and Hanken Grotesk under the SIL Open Font License
```

A page's modules import `../../core/index.mjs`. That is a path in the checkout, and at the root of a host it resolves to `/core/index.mjs`, so the browser runs the files in `core/` unchanged. The server sends only the files `isPublicAsset()` lists.

The home page prints its own size. `lib/render.mjs` renders it until the numbers match the bytes, and a test compares them with what the server sends.

`lib/setup-plan.mjs` repeats names from the adapter guides. When a guide changes, change it too. The tests check every combination's imports, JSON, flags and settings against the code, run the custom, Node.js and Next.js files, and look up every command's path from the folder the plan names. They can't tell whether a caveat is still true.

`site/` is not part of `npm test`, the release archive or the npm package. CI runs its tests in a step of their own.
