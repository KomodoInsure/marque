# Marque on AWS

This adapter serves Marque's compact HTML to user-initiated AI retrieval readers (`ChatGPT-User`, `Claude-User`, `Perplexity-User`) on a site behind Amazon CloudFront. Browsers, hosted interactive browsers, search and indexing crawlers, and model training crawlers receive your origin page unchanged. Two build options, [`--markdown-by-accept` and `--observe-agents`](#opt-in-agent-routing), are off by default and widen which agents the Lambda sees, never which people. All matching and HTML rewriting come from [`core/`](../../core/README.md).

- Exact, reviewed public paths only
- `User-Agent` treated as an unverified format hint (see [`core/README.md`](../../core/README.md#user-agents))
- Fallback to the original page on any ambiguity
- Rewritten responses marked `Cache-Control: private, no-store` so shared caches never store them

Marque is licensed `AGPL-3.0-only`. `dist/marque-lambda.zip` and `dist/marque-analytics-consumer.zip` each bundle the repo root `LICENSE` at the zip root next to unmodified JavaScript source and a `package.json`. The build fails if `LICENSE` is missing.

By default nothing runs continuously. The stack deploys one `cloudfront-js-2.0` viewer-request function and one on-demand arm64 Lambda (`nodejs22.x` or `nodejs24.x`) behind an `AWS_IAM` Function URL restricted to CloudFront Origin Access Control (OAC). There is no ECS, EC2, API Gateway, VPC/NAT, WAF, provisioned concurrency, or custom cache policy. [Durable analytics](#durable-analytics-with-sqs-and-optional-sns) is opt-in and adds an SQS queue, which Lambda polls all the time, and a second on-demand Lambda.

## Enrolled behavior and the `Host` constraint

Before enrolling a page, run the raw-response check in [`core/README.md`](../../core/README.md#checking-a-page-before-enrolling) to verify its facts exist in pre-hydration HTML without CSS-hidden price conflicts.

Each enrolled path gets one exact-path CloudFront behavior configured with all 7 HTTP methods, `Managed-CachingDisabled`, `Managed-AllViewerExceptHostHeader`, and the Marque `viewer-request` function. By default that function sends only eligible reader `GET` requests to the Lambda. Every other request on that path reaches your site origin with cookies, `Authorization`, query string, conditional headers such as `If-None-Match`, Next.js/RSC headers, CORS `OPTIONS`, and `POST` intact, with nothing shared-cached on enrolled paths.

On enrolled paths, `Host` is always set to the origin's own domain (never the viewer's domain).

- Your site origin receives `Host: <SiteOriginDomain>`.
- The Lambda receives `Host: <function-url-domain>`.

CloudFront binds origin request policies to the behavior (never per origin), and a Lambda Function URL rejects a foreign `Host`, so one behavior cannot forward the viewer `Host` to both origins. A site that requires the viewer `Host` header on an enrolled path is unsupported by this topology, with no silent fallback. Keep such pages off the enrolled list. Unenrolled paths keep your existing `DefaultCacheBehavior`.

| File | Purpose |
| --- | --- |
| [`template.yaml`](template.yaml) | SAM/CloudFormation source template with placeholders rendered by the build |
| [`parameters.example.json`](parameters.example.json) | Sample parameters for a standalone test stack (no secrets or real hosts) |
| [`scripts/build.mjs`](scripts/build.mjs) | Local build and packager using Node 22+ and `/usr/bin/zip` only |
| [`scripts/preload.mjs`](scripts/preload.mjs) | Optional offline generator of [preloaded pages](#preload-pages) |
| [`cloudfront-viewer-request.mjs`](cloudfront-viewer-request.mjs) | Generates viewer-request code with reader regex and unsafe headers read from core, plus the conditional request headers |
| [`handler.mjs`](handler.mjs) | Lambda Function URL payload 2.0 handler (see [`lambda-url-v2.contract.md`](lambda-url-v2.contract.md)) |
| [`consumer.mjs`](consumer.mjs) | Optional second Lambda that delivers queued analytics events from SQS to your collector or to PostHog |
| `*.fixtures.mjs`, `*.test.mjs` | Contract suites and package end-to-end suite ([`e2e-package.test.mjs`](e2e-package.test.mjs)) |

## Build, package, and test locally

Everything below runs offline with zero AWS credentials.

```sh
cd adapters/aws
npm run build                                                # writes dist/ (same as npm run package)
npm run build -- --public-paths '["/pricing","/docs/api"]'   # custom enrolled paths in one command
npm run build -- --markdown-by-accept --observe-agents        # opt-in agent routing, both off by default
npm run build -- --public-paths '["/products"]' --actions ./site-actions.json   # opt-in site actions
npm run build -- --public-paths '["/products"]' --preload ./marque.preload.json # opt-in preloaded pages
npm test                                                     # builds into a temp dir, needs no dist/
npm run verify                                               # builds dist/, then runs tests
```

The build renders `dist/template.yaml` from a single list of public paths covering the `PublicPaths` parameter (`Default` and its single `AllowedValues` entry so mismatched deploys fail), one exact-path `CacheBehaviors` entry per path, and the inlined `FunctionCode`. The two [agent routing options](#opt-in-agent-routing) are pinned the same way, and [`--actions`](#opt-in-site-actions) is what makes `SiteActions=true` a valid value. You never hand-edit `template.yaml` to change any of them.

Before touching `dist/`, the build rejects wildcards (`*`), `\`, `//`, `?`, `#`, `%`, whitespace, control characters, dot segments, duplicates, and paths longer than 255 characters (CloudFront's `PathPattern` limit). `/` and `/docs/api` are valid. CloudFront allows 25 cache behaviors per distribution by default.

Keep `--stack-name` at 42 characters or fewer so `${AWS::StackName}-marque-viewer-request` and `${AWS::StackName}-marque-lambda-oac` stay within CloudFront's 64-character name limit.

| Artifact in `dist/` | Description |
| --- | --- |
| `cloudfront-viewer-request.js` | Generated function code (fails the build above 10,240 bytes or outside `cloudfront-js-2.0`) |
| `lambda/` | SAM `CodeUri` containing `handler.mjs`, `LICENSE`, `package.json` (`AGPL-3.0-only`, `#marque/*` imports map), the runtime `core/*.mjs` and `analytics/*.mjs` modules, and `cache/index.mjs`, `policy.mjs`, `memory.mjs`, and `front.mjs`. With [`--actions`](#opt-in-site-actions), also `marque.actions.json`, and with [`--preload`](#preload-pages), `marque.preload.json` |
| `marque-lambda.zip` | Same files at the zip root (`Handler: handler.handler`), byte-for-byte reproducible via fixed mtimes and `zip -X`, independent of paths and agent routing options. Of the build options, only `--actions` and `--preload` change it |
| `consumer/` | SAM `CodeUri` of the optional analytics consumer: `consumer.mjs`, `LICENSE`, `package.json`, and only the `analytics/*.mjs` and `core/*.mjs` modules it uses. Always built, deployed only with `AnalyticsDurable=true` |
| `marque-analytics-consumer.zip` | Same files at the zip root (`Handler: consumer.handler`), reproducible in the same way |
| `template.yaml` | Self-contained, deployable SAM/CloudFormation template |

The end-to-end suite builds into fresh temporary directories outside the checkout, unzips both Lambda zips, proves via a module resolve hook that every import stays inside the extracted directories, reruns the Lambda contract suite against the extracted handler, and drives viewer requests through the generated CloudFront Function, a CloudFront simulator configured from the rendered template's behaviors, OAC/`AWS_IAM`, the extracted Lambda, and the Kestrel origin (`integration/site/origin.mjs`). [`integration/aws-queue.test.mjs`](../../integration/aws-queue.test.mjs) runs both extracted Lambdas with in-memory SQS, SNS, and Secrets Manager stand-ins between them and the real reference collector.

Neither zip contains the AWS SDK. Durable analytics loads the SDK v3 clients that Lambda's Node.js runtimes include, and only once it has an event to send.

## Deploy option A for an existing CloudFront distribution

This is the recommended production path. Your distribution, custom domain, TLS certificate, and `DefaultCacheBehavior` stay untouched. Setting `ExistingDistributionId` skips distribution creation and deploys only the Lambda, its Function URL, the OAC, the CloudFront Function, and both Lambda permissions scoped to your distribution.

```sh
cd adapters/aws && npm run build -- --public-paths '["/pricing","/guides/migration"]'
sam deploy --template-file dist/template.yaml --stack-name marque \
  --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND --resolve-s3 \
  --parameter-overrides 'SiteOriginDomain=origin.example.com' 'ExistingDistributionId=E1234567890ABC'
```

Wire two items onto your existing distribution using the stack outputs.

1. **Add origin `marque-reader-lambda`** pointing to `ReaderFunctionUrlDomain` with `https-only`, `TLSv1.2`, and Origin Access Control set to `LambdaOriginAccessControlId`. Keep the exact origin ID `marque-reader-lambda` because the viewer-request function selects it by name.
2. **Add one behavior per enrolled path** matching the entries rendered in `dist/template.yaml`, using the exact path as `PathPattern`, your site origin as target, `redirect-to-https`, all 7 methods, `Managed-CachingDisabled` (`4135ea2d-6df8-44a3-9df3-4b5a84be39ad`), `Managed-AllViewerExceptHostHeader` (`b689b0a8-53d0-40ab-baf2-68738e2966ac`), and `CloudFrontFunctionArn` on `viewer-request`. Place these behaviors ahead of any broader matching pattern. Keep that origin request policy: it applies to your site's requests on these paths too. If you must write your own, it has to forward at least the ten headers in `LAMBDA_ORIGIN_REQUEST_HEADERS` ([`cloudfront-viewer-request.mjs`](cloudfront-viewer-request.mjs)), which is CloudFront's default quota.

If you enroll `/` on a distribution with `DefaultRootObject` set (such as `index.html`), verify live that CloudFront's root-object mapping does not rewrite `/` before the behavior or function matches it. Set `SiteOriginDomain` to the same HTTPS origin your distribution already calls.

## Deploy option B for a standalone test stack

Leave `ExistingDistributionId` empty to create a separate `*.cloudfront.net` distribution in front of your HTTPS origin without touching production DNS or certificates.

`SiteHostHeader` defaults to `origin` (`Managed-AllViewerExceptHostHeader` on non-enrolled paths) because your origin holds no TLS certificate for `*.cloudfront.net`. Switch `SiteHostHeader` to `viewer` (`Managed-AllViewer`) only when serving your real custom domain.

```sh
cd adapters/aws && npm run verify
cp parameters.example.json parameters.json   # set SiteOriginDomain to your HTTPS origin
# parameters.example.json omits PublicPaths, MarkdownByAccept and ObserveAgents so the rendered template's pinned Defaults apply.
# It omits SiteActions too, which stays off until you add it with PublicSiteOrigin.

# AWS SAM
sam deploy --template-file dist/template.yaml --stack-name marque-test \
  --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND --resolve-s3 \
  --parameter-overrides 'SiteOriginDomain=origin.example.com'

# Plain CloudFormation
aws cloudformation package --template-file dist/template.yaml \
  --s3-bucket '<artifact-bucket>' --output-template-file dist/packaged.yaml
aws cloudformation create-stack --stack-name marque-test --template-body file://dist/packaged.yaml \
  --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND --parameters file://parameters.json
```

`dist/marque-lambda.zip` also works for direct code updates via `aws lambda update-function-code --function-name '<name>' --zip-file fileb://dist/marque-lambda.zip`.

### Smoke test

Run these checks against the `DistributionDomainName` output (or your domain for option A). Reader optimization checks use real `GET` requests (`-sD - -o /dev/null`) because `HEAD` bypasses to the unoptimized origin by design.

```sh
D=$(aws cloudformation describe-stacks --stack-name marque-test \
  --query "Stacks[0].Outputs[?OutputKey=='DistributionDomainName'].OutputValue" --output text)
curl -sD - -o /dev/null "https://$D/pricing" -A 'Mozilla/5.0'       # browser gets site page and origin Cache-Control
curl -sD - -o /dev/null "https://$D/pricing" -A 'Claude-User/1.0'   # reader gets private, no-store and Vary with User-Agent
curl -sD - -o /dev/null "https://$D/pricing" -A 'Mozilla/5.0'       # browser again gets site page
curl -sD - -o /dev/null "https://$D/pricing" -A 'Claude-User/1.0'   # reader again gets private, no-store
curl -sD - -o /dev/null "https://$D/pricing" -A 'Claude-User/1.0' -H 'Cookie: session=x'          # credentials return unoptimized site page
curl -sD - -o /dev/null "https://$D/pricing" -A 'Claude-User/1.0' -H 'Authorization: Bearer x'    # credentials return unoptimized site page
curl -sI "https://$D/pricing" -A 'Claude-User/1.0'                  # HEAD bypasses to the unoptimized origin by design
curl -sD - -o /dev/null "https://$D/account" -A 'Claude-User/1.0'   # unenrolled route returns untouched origin response
curl -s -o /dev/null -w '%{http_code}\n' "$(aws cloudformation describe-stacks --stack-name marque-test \
  --query "Stacks[0].Outputs[?OutputKey=='ReaderFunctionUrl'].OutputValue" --output text)pricing"   # 403 unsigned direct call
```

## Opt-in Markdown

Set the stack parameter `Markdown=true` (Lambda variable `MARQUE_MARKDOWN`, default `false`) to answer readers whose `Accept` prefers Markdown with `Content-Type: text/markdown; charset=utf-8`. Readers that do not ask for Markdown, and pages core cannot safely convert, still get compact HTML.

Optionally add `MarkdownForReaders=true` (Lambda variable `MARQUE_MARKDOWN_FOR_READERS`, default `false`, requires `Markdown=true`) to serve Markdown directly to the three named readers (`ChatGPT-User`, `Claude-User`, `Perplexity-User`) even when they send `Accept: text/html...`, `Accept: */*`, or no `Accept` header, unless their `Accept` explicitly refuses Markdown (`text/markdown;q=0`) or is malformed. Named readers then use the separate Markdown cache slot when `ReaderCache=true`, keeping HTML and Markdown entries isolated. It never applies to browsers, crawlers, or unnamed `MarkdownByAccept` clients.

`Markdown=true` also needs `PublicSiteOrigin` (Lambda variable `MARQUE_SITE_ORIGIN`), your site's exact public `https` origin:

```sh
sam deploy ... --parameter-overrides 'SiteOriginDomain=origin.example.com' 'Markdown=true' 'PublicSiteOrigin=https://www.example.com'
```

Markdown names its source and resolves links with that origin. It never uses `SiteOriginDomain`, the Function URL, or a `Host` header, so your backend's address does not reach readers. The stack is refused without it. A Lambda configured by hand with `MARQUE_MARKDOWN=true` and a missing or invalid `MARQUE_SITE_ORIGIN` answers `500 config-invalid`.

CloudFront needs no change: enrolled behaviors already forward `Accept` and cache nothing. Generated copies in either format carry `Cache-Control: private, no-store`, with `User-Agent` and `Accept` in `Vary`.

## Opt-in site actions

Some pages offer a lookup that only works through JavaScript, so a reader cannot see how to use it. You can declare it as an **action**: a plain `GET` form that Marque adds to that page's compact HTML, and to its Markdown if you [turned that on](#opt-in-markdown). It is off by default.

An action must be safe for anyone to call, any number of times: public, read-only, and on your own site. **Marque publishes the address. It never calls it, and does not check that it works.** The list is public too, so put nothing secret in it.

1. Write the list to a file, such as `adapters/aws/site-actions.json`. `path` is an enrolled page. `endpoint` is a path on the same site that is **not** enrolled, so calls to it go straight to your site and never reach the Lambda.

   ```json
   [
     {
       "path": "/products",
       "title": "Check availability",
       "endpoint": "/api/availability",
       "fields": [
         {
           "name": "sku", "label": "Product", "type": "select", "required": true,
           "options": [{ "value": "desk", "label": "Desk" }, { "value": "chair", "label": "Chair" }]
         },
         {
           "name": "store", "label": "Store", "type": "select", "required": true,
           "options": [{ "value": "north", "label": "North" }, { "value": "south", "label": "South" }]
         }
       ]
     }
   ]
   ```

   A field is a `select`, a `number`, or a `checkbox`. There is no free text.

2. Build with it. A relative file name starts from `adapters/aws`. The file must be JSON in valid UTF-8. An invalid list or invalid bytes fail the build before `dist/` is touched.

   ```sh
   npm run build -- --public-paths '["/products"]' --actions ./site-actions.json
   ```

3. Deploy the template and the Lambda from that one build, with both parameters:

   ```sh
   sam deploy --template-file dist/template.yaml ... --parameter-overrides 'SiteOriginDomain=origin.example.com' \
     'SiteActions=true' 'PublicSiteOrigin=https://www.example.com'
   ```

   `PublicSiteOrigin` is needed even with Markdown off, because it is the only address that actions use. The stack is refused without it. A build without `--actions` refuses `SiteActions=true`.

4. Check what a reader gets, and that the endpoint answers. Compare with the page in a browser, which must be unchanged.

   ```sh
   curl -s "https://www.example.com/products" -A 'Claude-User/1.0' | grep -c 'action="/api/availability"'   # 1
   curl -s "https://www.example.com/api/availability?sku=desk&store=north"                                 # your own answer
   ```

### Why the list is in the zip

Lambda allows 4 KB for all environment variables together, and a list of actions can be larger. The build therefore writes the checked list to `marque.actions.json`, next to `handler.mjs`, and the stack only passes a switch. **No variable or parameter takes the list itself.** To change an action, build and deploy again.

| Where | Setting | Effect |
| --- | --- | --- |
| Build | `--actions <file>` | Puts the list in the zip and allows `SiteActions=true` |
| Stack parameter | `SiteActions` (default `false`) | Sets `MARQUE_ACTIONS_ENABLED` |
| Lambda variable | `MARQUE_ACTIONS_ENABLED` | Exactly `true` uses the bundled list, if there is one. Unset, empty, `false`, or anything else is off, and the file is not opened |
| Your own handler | `createHandler({ actions })` | Uses exactly this list. It reads neither the file nor the variable, see the [contract](lambda-url-v2.contract.md#site-actions) |
| Stack parameter | `FetchHtmlForActions` (default `false`) | Sets `MARQUE_FETCH_HTML_FOR_ACTIONS`. Does nothing unless `SiteActions=true` |
| Lambda variable | `MARQUE_FETCH_HTML_FOR_ACTIONS` | Exactly `true` asks an [origin that serves its own Markdown](#origins-that-serve-their-own-markdown) for HTML. Anything else is off |
| Your own handler | `createHandler({ fetchHtmlForActions })` | The same as a boolean, default `false` |
| Stack parameter | `ActionIds` (default `{}`) | Sets `MARQUE_ACTION_IDS`. Needs analytics |
| Lambda variable | `MARQUE_ACTION_IDS` | JSON object from endpoint path to alias. [Counts the pages served with those actions](#count-the-actions-that-readers-see) |
| Your own handler | `createHandler({ actionIds })` | The same as an object or a `Map`. It replaces the variable's |

On a Lambda that you configure by hand, a zip with actions changes nothing by itself. To turn them on, set both `MARQUE_ACTIONS_ENABLED=true` and `MARQUE_SITE_ORIGIN`. With the first alone, every request is a `500 config-invalid`.

### Origins that serve their own Markdown

Some site builders choose a format by `Accept`, and answer a reader that names Markdown with their own `text/markdown`. Marque only rewrites HTML, so by default that answer passes through and **those readers never see the action**. To change that, add `FetchHtmlForActions=true`, normally together with `Markdown=true`:

```sh
sam deploy --template-file dist/template.yaml ... --parameter-overrides 'SiteOriginDomain=origin.example.com' \
  'SiteActions=true' 'FetchHtmlForActions=true' 'Markdown=true' 'PublicSiteOrigin=https://www.example.com'
```

It needs no new build. The Lambda then asks your origin for `Accept: text/html`, but only when all of these hold:

- the request is one Marque may rewrite, and actions are on
- this exact page has an action
- the request's `Accept` names `text/markdown`
- it is not conditional (`If-Match`, `If-None-Match`, `If-Modified-Since`, `If-Unmodified-Since`)
- it is not signed (`Signature`, `Signature-Input`, `Signature-Agent`)

Every other request keeps its own `Accept`. Core always sees the original one, so a reader that prefers Markdown gets Marque's Markdown with the action, within the [limits](#limits) below.

Know the tradeoffs before you turn it on:

- With `Markdown=false`, those readers get compact HTML instead of your origin's Markdown.
- If core cannot rewrite the page, for example because it is over 2 MiB, not public, or an empty JavaScript shell, they get your origin's full HTML, not its Markdown.

To undo only this, deploy with `FetchHtmlForActions=false`. With `SiteActions=false` it does nothing, so you can leave it on.

### Turn them off

- **Without a build:** deploy with `SiteActions=false`. The Lambda then does not open the file at all.
- **Fastest:** set `MARQUE_ACTIONS_ENABLED=false` on the function in the Lambda console, and keep its other variables. The next deployment that changes the function's configuration can set it back, so change the parameter too.
- **For good:** build without `--actions`, and pass `SiteActions=false` in that deployment. A stack remembers its last parameters, and the new template refuses a remembered `true`.

None of these needs a cache invalidation.

### Limits

- **A page can be served without its action.** A rewritten page must be smaller than the original, action included, and must have a safe place for the form. What a reader gets depends on what it asks for:
  - **A reader that does not ask for Markdown never gets it.** If compact HTML cannot carry the action, the reader gets the ordinary compact HTML without it, or the original page if there is nothing to compact.
  - **With `Markdown=true`, a reader that prefers Markdown** gets Markdown with the action if that is smaller than the original and compact HTML cannot carry the action, even when the compact HTML without it is smaller still. When compact HTML does carry the action, Markdown without it never replaces that.
  - **When neither format can carry the action, or both can,** the usual size rules choose between compact HTML and Markdown, as on a page without actions.

  No event or log line says that an action was left out, so repeat step 4 after a deployment and when the page changes.
- **By default, only the three named readers see it.** People, crawlers, and requests that Marque passes through, such as one with a cookie or a query string, get your page as it is.
- **With [`--markdown-by-accept`](#opt-in-agent-routing) and `Markdown=true`, other eligible clients that prefer Markdown can see it too.** They get Markdown with the action if that fits, ordinary Markdown without it if only that is smaller than the original, or else your origin's page. They never get compact HTML, with or without the action.
- **A form that the page already has wins.** An action with the same endpoint as one of the page's own forms is not added again.
- **Analytics does not count actions unless you ask it to.** `marque.response.v1` and `marque.agent_observation.v1` stay the same with or without actions, and never name one. With [`ActionIds`](#count-the-actions-that-readers-see) and analytics on, a separate `marque.action.v1` event also counts each page served with an action, by an alias that you choose. Calls to the endpoint are your site's own to count: Marque never sees them.

## Opt-in agent routing

Two independent build options send more agents to the Lambda. Both are off by default, and a build without them produces the same CloudFront Function as before.

**If you only want to know which agents visit, start with logs, not `--observe-agents`.** CloudFront standard or real-time logs record the `User-Agent` of every request, and AWS WAF Bot Control logs also label bots that AWS has verified. Neither puts anything in the agent's path, and both see the requests that the Lambda [cannot](#what-cannot-be-observed). Marque does not set them up or read them, and AWS bills for them separately. Choose `--observe-agents` when you want those visits as Marque events and accept [what it costs](#what---observe-agents-costs).

| Build option | Parameter and Lambda variable | Effect |
| --- | --- | --- |
| `--markdown-by-accept` | `MarkdownByAccept`, `MARQUE_MARKDOWN_BY_ACCEPT` | Clients other than the three named readers can also get Markdown, when their `Accept` strictly prefers it |
| `--observe-agents` | `ObserveAgents`, `MARQUE_OBSERVE_AGENTS` | Agents other than the named readers are also counted in analytics. They get your original page, [through the Lambda](#what---observe-agents-costs) |

```sh
npm run build -- --markdown-by-accept --observe-agents
sam deploy --template-file dist/template.yaml ... --parameter-overrides 'SiteOriginDomain=origin.example.com' \
  'Markdown=true' 'PublicSiteOrigin=https://www.example.com' 'AnalyticsJson=true'
```

**These are set by the build, not at deploy time**, because the CloudFront Function and the Lambda must agree. The rendered template allows only the value it was built with, so CloudFormation refuses an override. To change one, build and deploy again. Your enrolled behaviors do not change, with option A either.

### What --observe-agents costs

An observed agent gets your original page through the Lambda instead of straight from your site. That is a proxy, with four effects on search crawlers, training crawlers, and interactive agents:

1. **Large pages fail.** A page over `MaxResponseBytes` (4 MiB by default, 4.5 MB at most), or whose response envelope exceeds 6 MB, returns `502 response-too-large`.
2. **Slow pages fail.** If your origin takes longer than `OriginTimeoutMs` (5 seconds by default), the agent gets `504 upstream-timeout`.
3. **Cache headers change.** A `200` carries `Cache-Control: private, no-store`, and your CDN cache headers are removed.
4. **Your origin does not see the agent.** It sees `User-Agent: Marque-Origin-Fetch/1`, so its own logs, bot rules, and prerendering for crawlers no longer apply. Do not observe agents on pages that treat them specially.

Each observed request is also a Lambda invocation, and crawlers can send many. Requests with cookies, credentials, a query string, or conditional headers, and any method but `GET`, stay on your site and are not observed.

### Where the settings live

`--observe-agents` reads its agent list from `core/index.mjs`. The build fails with a clear message, before touching `dist/`, if that core does not export one.

### What each option depends on

- `MarkdownByAccept` needs `Markdown=true` and `PublicSiteOrigin`. The stack is refused without them. A Lambda configured by hand ignores the setting instead, and returns the original page.
- `ObserveAgents` needs [analytics](#opt-in-response-analytics): `AnalyticsJson=true` or `AnalyticsDurable=true`. The stack is refused without either, because agents would go through the Lambda with nothing counted.
- An observed agent's event has the schema `marque.agent_observation.v1`. JSON lines and durable analytics both carry it. The named readers keep `marque.response.v1`, so the log queries below still count readers only.
- With `ObserveAgents` off, analytics counts the three named readers only, even if `MarkdownByAccept` serves Markdown to another client.

### Which requests the function sends to the Lambda

The request must first be a safe anonymous `GET`, by the same [rules as for readers](#architecture-and-request-rules). Then the first match wins:

| `x-marque-variant` | Request | Origin |
| --- | --- | --- |
| `reader` | `User-Agent` is a named reader | Lambda |
| `reader` | With `--markdown-by-accept`: `Accept` strictly prefers `text/markdown`, there is no sign of a browser, and the `User-Agent` is not a known browser, search, or training agent | Lambda |
| `observe` | With `--observe-agents`: `User-Agent` matches core's agent list, a `Signature-Agent` header is present, or `Accept` strictly prefers `text/markdown` | Lambda, never optimized |
| `origin` | Everything else | Your site |

A sign of a browser is `Sec-Fetch-User`, `Upgrade-Insecure-Requests`, `Sec-Purpose`, `Purpose`, or any `Sec-Fetch-Mode`, `Sec-Fetch-Dest`, or `Sec-Fetch-Site` that a programmatic `fetch()` does not send, such as `navigate`, `document`, or `none`. The function only filters. Core in the Lambda decides who gets Markdown. A signed request is not ruled out here, because known fetchers sign too: core serves those, and gives signed interactive browsers the original page.

**People are never sent to the Lambda.** A browser's page load has no agent name, no `Signature-Agent`, and no preference for Markdown, so it goes straight to your site.

### What cannot be observed

**Some agent requests can never be seen by the Lambda, with either option.** These always go straight to your site, and are neither counted nor answered with Markdown:

- signed-in requests: any cookie, `Authorization`, `Proxy-Authorization`, or `Poppy-Session`
- any query string
- conditional requests, such as `If-None-Match`
- any method but `GET`
- requests with `no-transform` or a malformed `Cache-Control`, or another of core's unsafe request headers

This is a limit of the design, not a setting. OAC replaces the viewer's `Authorization` before the Lambda sees it, and the Lambda fetches your page anonymously, so it could not answer such a request correctly. Agent counts are therefore a lower bound. An agent that looks exactly like a browser is not seen either.

### Names are claims, not proof

This stack does not verify bots. It has no WAF, and `requestContext.authorizer.iam` only proves that CloudFront made the call. A `User-Agent` or `Signature-Agent` can be sent by anyone, so events describe agents as claimed. If you have real evidence, a custom handler can pass it with [`getAgentEvidence`](lambda-url-v2.contract.md#agent-evidence). Never build it from a header that a viewer could have sent.

## Opt-in page cache

By default the Lambda fetches and optimizes a page again for every request. With `ReaderCache=true`, each running Lambda instance keeps the pages it has optimized in its own memory:

```sh
sam deploy ... --parameter-overrides 'SiteOriginDomain=origin.example.com' 'ReaderCache=true'
```

It needs no new build and adds no AWS resource. It helps when assistants come back to the same pages while an instance is warm. Instances share nothing, and a new one starts empty unless you [preload pages](#preload-pages).

| Parameter | Lambda variable | Effect |
| --- | --- | --- |
| `ReaderCache` | `MARQUE_CACHE` | `true` turns the cache on. Default `false`. |
| `ReaderCachePreload` | `MARQUE_CACHE_PRELOAD` | `true` (default) uses the pages bundled with `--preload`, if there are any. `false` ignores them. |
| `ReaderCacheMaxTtlMs` | `MARQUE_CACHE_MAX_TTL_MS` | The longest a page is used without asking your origin, `0` to `86400000` (24 hours). Default 5 minutes. `0` asks every time. |
| `ReaderCacheMaxStaleRevalidateMs` | `MARQUE_CACHE_MAX_STALE_REVALIDATE_MS` | How long an expired page is kept so that your origin can confirm it, `0` to `2592000000` (30 days). Default 1 hour, or 7 days once the instance has loaded at least one preloaded page. |

What it does:

- **Your origin decides how long.** A page is used without asking for as long as its own `Cache-Control` or CDN cache header allows a shared cache to, up to `ReaderCacheMaxTtlMs`. After that the Lambda sends the page's `ETag` in `If-None-Match` and uses the page again only if your origin answers `304`. These requests carry `Cache-Control: max-age=0`. If your origin is down, readers get the error, never an old page. A `304` that the Lambda did not ask for is an error too, `502 upstream-error`.
- **Only pages that anyone may see are kept.** A page with `private`, `no-store`, or `Set-Cookie`, or one that names a header other than `Accept`, `Accept-Language`, or `Accept-Encoding` in `Vary`, such as `Cookie` or `User-Agent`, is optimized each time as before.
- **Formats and clients never mix.** HTML for the named readers, Markdown for them, and Markdown for [other clients](#opt-in-agent-routing) are three separate caches. Browsers, crawlers, observed agents, and any request that Marque passes through never touch one.
- **`Accept` counts as your origin sees it.** If your page varies on `Accept` or `Accept-Language`, each value gets its own copy, at most 4 per page. With `FetchHtmlForActions=true`, all readers that want Markdown of a page with an action share one, because your origin gets `Accept: text/html` for all of them.
- **Nothing outside changes.** Every response is still `Cache-Control: private, no-store`, and [analytics](#opt-in-response-analytics) counts a cached page like any other. `processingUs` is `null` for it, because core did no work.

**Memory.** Each of the up to three caches holds at most 64 pages and 4 MiB, and no page over 512 KiB. That fits the default `ReaderMemorySize` of 256 MB for ordinary pages. Check `Max Memory Used` in the `REPORT` log line after you turn it on.

**There is no purge.** If you must withdraw a page at once, deploy with `ReaderCache=false`, or set `ReaderCacheMaxTtlMs=0` in advance for a site where a few minutes matter.

### Preload pages

A new instance starts with an empty cache, so its first reader waits for a whole page to be fetched and optimized. You can put optimized pages in the zip instead. **A preloaded page is never served unasked:** your origin has to confirm it with a `304` first. That saves the download and core's work, not the trip to your origin. If the page has changed, the reader gets the new one in the same request.

Each page needs an `ETag`, and your origin must answer `If-None-Match` with `304`.

1. Capture the pages exactly as the Lambda would fetch them: from the origin domain, with `Accept: text/html`, `Accept-Encoding: identity`, `User-Agent: Marque-Origin-Fetch/1`, and `x-marque-origin-fetch: 1`. Save them in `snapshots.json`, with the body uncompressed. This file works as it is:

   ```json
   {
     "schema": "marque.aws.preload-snapshots.v1",
     "capturedAt": "2026-12-20T12:00:00Z",
     "entries": [
       {
         "path": "/pricing",
         "accept": "text/html",
         "headers": {
           "content-type": "text/html; charset=utf-8",
           "cache-control": "public, max-age=0, must-revalidate",
           "etag": "\"v1\"",
           "vary": "Accept-Encoding, Accept"
         },
         "body": "<!doctype html><html lang=\"en\"><head><title>Pricing</title><style>.plan{display:grid;gap:16px;padding:24px}</style></head><body><main><h1>Pricing</h1><p>The Team plan costs $20 per person each month.</p></main><script src=\"/app.js\"></script></body></html>"
       }
     ]
   }
   ```

   `accept` and `acceptLanguage` say what the page was captured with, and `null` means without that header. Both are optional unless the page names the header in `Vary`. `status` can only be `200`. Use `bodyBase64` in place of `body` for a page that is not UTF-8.

2. Make the preload. This runs offline and checks every page with the real handler, first as it is fetched and then as a new Lambda would confirm it:

   ```sh
   npm run preload -- --snapshots ./snapshots.json --out ./marque.preload.json \
     --origin-base-url https://origin.example.com \
     --public-paths '["/pricing"]' --routes '["/pricing"]' --representations html
   ```

3. Build with it, and deploy that build with `ReaderCache=true`:

   ```sh
   npm run build -- --public-paths '["/pricing"]' --preload ./marque.preload.json
   ```

Add these to step 2 when your stack uses them, and `--actions` and `--markdown-by-accept` to step 3 as well:

| Generator option | When |
| --- | --- |
| `--site-origin https://www.example.com` | Your stack sets `PublicSiteOrigin`. Markdown and actions need it |
| `--markdown` | `Markdown=true`. Add `markdown` to `--representations` to preload Markdown too. If your page has `Accept` in `Vary`, that needs a second snapshot, captured with `"accept": "text/markdown"` |
| `--markdown-for-readers` | `MarkdownForReaders=true`. Needs `--markdown` |
| `--markdown-by-accept` | Your build has it. Needs `--markdown`. Its pages are `markdown-by-accept` in `--representations` |
| `--actions ./site-actions.json` | `SiteActions=true`, with the same file as your build |
| `--fetch-html-for-actions` | `FetchHtmlForActions=true`. On a page with an action, one snapshot with `"accept": "text/html"` is then enough for HTML and Markdown |
| `--max-response-bytes` | `MaxResponseBytes` is below 2 MiB |

`--origin-base-url` is `https://` and your `SiteOriginDomain`, followed by `OriginPathPrefix` if you set one.

And these to choose what is in the file:

| Generator option | Meaning |
| --- | --- |
| `--routes`, `--representations` | Only these paths and kinds. Default: every public path, and every kind that the settings allow |
| `--accept-html`, `--accept-markdown`, `--accept-language` | The header values that your readers send, for pages that vary on them. Repeat an option for more than one. Default `text/html`, `text/markdown`, and none. A reader that sends another value gets the page as without a preload |
| `--max-stale-revalidate-ms` | How long after `capturedAt` the pages can be used. Default 7 days. For longer, raise `ReaderCacheMaxStaleRevalidateMs` too |
| `--captured-at` | Replaces `capturedAt` in the snapshots |
| `--cache-namespace`, `--cache-version` | Only for a handler of your own that sets them. A built Lambda has neither, so the build refuses such a file |

**Make a new preload whenever something behind it changes:** the pages, `core/`, `cache/`, or `handler.mjs`, the actions, the origins, or any of the settings above. The file records them all. The build refuses a file that does not match its code, paths, actions, or `--markdown-by-accept`, and leaves `dist/` as it was. The Lambda refuses one that does not match the stack's own settings, and then serves pages as without a preload, never an error. With `TimingSampleRate` above 0, it logs one line with `"code":"preload_rejected"` and the reason. The same input always gives the same file, which holds at most 4 MiB.

Keep `snapshots.json` and `marque.preload.json` out of version control, because they hold whole pages. `.gitignore` here already names both.

### Turn the cache off

Deploy with `ReaderCache=false`. That is a complete rollback, whatever the other parameters say: the Lambda then neither loads the cache's code nor opens the preload, and holds no pages. `ReaderCachePreload=false` ignores only the preloaded pages. Neither needs a build or a cache invalidation.

### In code

A custom handler can pass `cache` to `createHandler()`: `true`, or an object with the options of [`createCompactHtmlCache()`](../../cache/README.md), such as `maxEntries`, a shared `store`, and `frontCache`. See the [contract](lambda-url-v2.contract.md#page-cache). A preload goes only into the handler's own memory, so `cache.preload` cannot be combined with `store` or `frontCache`.

## Opt-in stage timing

To see where the time of a request goes, let the Lambda time a share of them:

```sh
sam deploy ... --parameter-overrides 'SiteOriginDomain=origin.example.com' 'TimingSampleRate=0.05'
```

`TimingSampleRate` (`MARQUE_TIMING_SAMPLE_RATE`) is a share from `0`, the default and off, to `1`, every request. Each sampled request that gets as far as your origin or the cache writes one JSON line to the log group:

```json
{"schema":"marque.aws.timing.v1","ts":"2026-12-21T17:51:16Z","page":"/pricing","result":"compact","format":"html","cache":"miss","preloaded":false,"originStatus":200,"originFetches":1,"totalUs":48210,"originHeadersUs":31877,"bodyReadUs":9120,"compactUs":3954,"cssUs":1876,"actionsUs":642,"markdownUs":null}
```

| Field | Meaning |
| --- | --- |
| `page` | The page ID, as in [analytics](#opt-in-response-analytics), or `null` for a path that is not a safe one |
| `result`, `format` | `compact`, `original`, or `error`, and `html` or `markdown` for a compact page |
| `cache` | `off`, `bypass` (a request that may not use the cache), `miss`, `hit`, `revalidated` (confirmed with a `304`), or `coalesced` (shared another request's fetch) |
| `preloaded` | `true` when this was the first use of a preloaded page |
| `originStatus`, `originFetches` | The last status from your origin, and how many requests it took. `2` means that a `304` could not be used |
| `totalUs` | From the first step towards your origin to the finished response |
| `originHeadersUs` | Waiting for your origin's response headers, over all fetches |
| `bodyReadUs` | Downloading the page |
| `compactUs`, `cssUs`, `actionsUs`, `markdownUs` | Core's own work: compact HTML, checking which content CSS hides, actions, and Markdown |

Times are whole microseconds of elapsed time, and `null` when a step did not happen or its time is not known. **Core's four stages are separate and never overlap,** so any one of them can be the longest, and you can add them up. Their sum is less than `totalUs`, which also covers the fetch and steps that have no field.

A line never holds a URL, query string, header, user agent, address, request ID, or error text. Timing is diagnostic only: it changes no page and no analytics event, and a clock, hook, or log that fails costs a measurement, never a response. In code, `createHandler()` takes `timingSampleRate`, `onTiming(summary)`, and `timingJsonLog`.

```
filter schema = "marque.aws.timing.v1"
| stats count(*) as requests, pct(totalUs, 50) as p50, pct(totalUs, 95) as p95, avg(originHeadersUs) as origin by page, cache, format
```

## Opt-in response analytics

Analytics answers one question: when an assistant fetched an enrolled page for a person, did it get the compact copy? It is off by default. Turn it on with a stack parameter:

```sh
sam deploy ... --parameter-overrides 'SiteOriginDomain=origin.example.com' 'AnalyticsJson=true'
```

The Lambda then writes one `marque.response.v1` JSON line per counted request to its log group, and one `marque.agent_observation.v1` line for each other agent with [`--observe-agents`](#opt-in-agent-routing). Responses do not change and never wait for the log write. Delivery is best effort: a line can arrive late or be lost if Lambda freezes or stops the environment first, so treat counts as estimates. To keep events through collector outages and send them to your own endpoint, see [Durable analytics](#durable-analytics-with-sqs-and-optional-sns).

```json
{"schema":"marque.response.v1","ts":"2026-12-21T17:51:16Z","environment":"production","adapter":"aws","page":"/pricing","reader":"Claude-User","result":"compact","reason":"optimized","htmlBytesBefore":6412,"htmlBytesAfter":2345}
```

| Parameter | Lambda variable | Effect |
| --- | --- | --- |
| `AnalyticsJson` | `MARQUE_ANALYTICS_JSON` | `true` writes the JSON lines. Default `false`. |
| `AnalyticsEnv` | `MARQUE_ANALYTICS_ENV` | `production` (default) or `test`. Use `test` on staging, because smoke tests send real reader requests. |
| `AnalyticsPageAliases` | `MARQUE_ANALYTICS_PAGE_ALIASES` | JSON object from enrolled path to page ID, such as `{"/pricing":"pricing"}`. Invalid JSON and invalid aliases are ignored. |
| `Metrics` | `MARQUE_METRICS` | `true` adds the serving metrics below to each event. Default `false`. It does nothing without analytics. |
| `ActionIds` | `MARQUE_ACTION_IDS` | JSON object from an action's endpoint path to an alias. Adds [`marque.action.v1` events](#count-the-actions-that-readers-see). Default `{}`, which is off. |

Setting `MARQUE_ANALYTICS_ENABLED=false` on the function also turns the lines off.

With `Metrics=true`, each event also carries a `metrics` object:

```json
{"schema":"marque.metrics.v1","format":"html","processingUs":3512,"region":"us-east-1","compression":null,"compressedBytesBefore":null,"compressedBytesAfter":null}
```

- **`format`** is `html` or `markdown` for a compact page, and `null` for an original or an error. `Markdown=true` adds it even without `Metrics`. A build with `--observe-agents` puts `format` on the event itself instead, and `metrics` repeats it only with `Metrics=true`.
- **`processingUs`** is how long Marque worked on the page, in microseconds of elapsed time. Timing starts in core's `onProcessingStart`, once your origin's whole response body has been read, so it includes neither the wait for the response headers nor the body download. It is `null` when that hook did not run (a bypassed request, an ineligible, unreadable, empty, or oversized page, or a custom core without the hook) or `optimize()` did not finish in time.
- **`region`** is the Lambda's own `AWS_REGION`, never a viewer or edge location from a header.
- **The compression fields** are always `null`, because the Lambda does not compress.

### What is counted

| Result | Meaning |
| --- | --- |
| `compact` | The reader got the compact HTML. |
| `original` | The reader got your origin's response unoptimized. `reason` says why, for example `no_change` or `cache_control_forbidden`. |
| `error` | Your origin answered `4xx` or `5xx`, the fetch to it failed or timed out, or the response was over a [size limit](#architecture-and-request-rules) (`too_large`). |

**Only requests that reach the Lambda are counted.** The CloudFront function sends browsers, crawlers, `HEAD`, and any reader request with cookies, credentials, a query string, a conditional header, or another bypass header straight to your site, so none of those appear. [`--observe-agents`](#opt-in-agent-routing) adds other agents, within the same limits. Compact share, `compact / (compact + original)`, therefore covers eligible reader requests, not all reader traffic. Requests the Lambda rejects before contacting your origin, such as an unsigned call, are not counted either.

A path containing `<`, `>`, `"`, a backtick, or non-ASCII characters is not a safe page ID, so its requests are not counted even with an alias.

### Count the actions that readers see

With [site actions](#opt-in-site-actions) on, `ActionIds` gives an action an alias for analytics, by its endpoint path:

```sh
sam deploy --template-file dist/template.yaml ... --parameter-overrides 'SiteOriginDomain=origin.example.com' \
  'SiteActions=true' 'PublicSiteOrigin=https://www.example.com' 'AnalyticsJson=true' \
  'ActionIds="{\"/api/availability\":\"check_stock\"}"'
```

The SAM CLI needs the inner quotes escaped like this. A value that arrives damaged is ignored without an error, so check that `MARQUE_ACTION_IDS` on the reader function reads `{"/api/availability":"check_stock"}`.

Each page served with that action then adds one `marque.action.v1` event, next to the unchanged `marque.response.v1`:

```json
{"schema":"marque.action.v1","ts":"2026-12-21T17:51:16Z","environment":"production","adapter":"aws","page":"/products","action":"check_stock","stage":"exposure","reader":"Claude-User","format":"html","outcome":null}
```

- **It counts pages served, not calls.** `stage` is always `exposure` here. Your site runs the endpoint, so it counts calls, results, and conversions itself, for example with the [same schema](../../analytics/README.md#action-events). Nothing joins these counts to one another or to a person.
- **Only what was served counts.** A page without room for its action, an original page, an error, and a timeout add nothing.
- **Only aliases leave the Lambda.** An event never holds an endpoint, URL, parameter, header, or personal data. An action without an alias is not counted, and its endpoint is never used instead.
- **An alias** is up to 64 lowercase letters, digits, `_`, and `-`, starting with a letter. Invalid JSON and invalid entries are ignored, and never affect a page.
- **`reader` is `null`** for a client that got Markdown through [`--markdown-by-accept`](#opt-in-agent-routing). It is counted even without `--observe-agents`.
- **JSON lines and [durable analytics](#durable-analytics-with-sqs-and-optional-sns) both carry it**, over SQS and SNS. The stack is refused with `ActionIds` and neither of them. Your collector must accept `marque.action.v1`.

To read these lines in CloudWatch Logs, use the commands below with `marque.action.v1` as the schema. You can pipe them into `marque report` too, which summarizes action events separately from reader responses. Or query them in Logs Insights:

```
filter schema = "marque.action.v1" and environment = "production"
| stats count(*) as exposures by page, action, reader, format
| sort exposures desc
```

### Read the events

Events contain no URLs, query strings, raw user agents, header values, cookies, IP addresses, request IDs, HTML, or error messages. **The log group itself is not identifier-free:** Lambda writes its own `START`, `END`, and `REPORT` lines there, and those carry request IDs. Export only the `marque.response.v1` lines, as below. `LogRetentionDays` applies to all of them.

Summarize the last 7 days with [`marque report`](../../cli/README.md#marque-report) (needs `jq`):

```sh
LOG_GROUP=$(aws cloudformation describe-stack-resource --stack-name marque \
  --logical-resource-id ReaderFunctionLogGroup \
  --query StackResourceDetail.PhysicalResourceId --output text)
aws logs filter-log-events --log-group-name "$LOG_GROUP" \
  --start-time $(( ($(date +%s) - 7 * 86400) * 1000 )) \
  --filter-pattern '{ $.schema = "marque.response.v1" }' \
  --query 'events[].message' --output json \
  | jq -r '.[] | rtrimstr("\n")' \
  | node ../../cli/check.mjs report
```

Or in CloudWatch Logs Insights, first the raw lines, then counts by page and reason:

```
filter @message like /^\{"schema":"marque\.response\.v1"/
| display @message
```

```
filter schema = "marque.response.v1" and environment = "production"
| stats count(*) as events by page, reader, result, reason
| sort events desc
```

The template pins `LoggingConfig: LogFormat: Text`, and the handler writes lines straight to stdout, because `console.log` in Lambda prefixes each line with a timestamp and request ID. If you run the handler with `LogFormat: JSON` and log events through `console.log` yourself, Lambda wraps each one. Use `--filter-pattern '{ $.message = "*marque.response.v1*" }'` and unwrap them with `jq -r '.[] | fromjson | .message'`. Never export the wrapped lines, which carry the request ID.

### In code

A custom handler can pass `analytics` to `createHandler()`: a function that receives each event, or an options object (`onEvent`, `sinks`, `jsonLog`, `pageAliases`, `actionIds`, `environment`). `writeLine` replaces the stdout writer. Responses never wait for a sink, and Lambda can freeze as soon as the response is sent, so delivery is best effort. Prefer the JSON lines, or `durableAnalytics`, to a sink that makes its own network call, which has more time to be cut off.

`durableAnalytics` queues each event before the response is returned. It takes a queue URL, a topic ARN, your own send callback, or any [queue driver](../../analytics/QUEUE.md#write-your-own-driver). See the [contract](lambda-url-v2.contract.md#durable-analytics).

## Durable analytics with SQS and optional SNS

This is off by default. When enabled, the reader Lambda sends events to SQS. A second Lambda ([`consumer.mjs`](consumer.mjs)) delivers them to your HTTPS collector or [straight to PostHog](#deliver-to-posthog). Once SQS accepts an event, it can retry outages and explicit refusals within its retention window. The queue removes a record once the destination acknowledges it.

```
AnalyticsDurableTransport=sqs (default)
  reader Lambda ─► AnalyticsQueue ─► consumer Lambda ─► your collector, or PostHog
                        └─ after 5 failed receives ─► AnalyticsDeadLetterQueue

AnalyticsDurableTransport=sns (opt-in, for more than one consumer)
  reader Lambda ─► AnalyticsTopic ─► AnalyticsQueue ─► (the same)
                        │   └─ SNS could not deliver ─► AnalyticsSubscriptionDeadLetterQueue
                        └─► any subscription you add
```

Start with SQS. Choose SNS only if something else also needs the events. The queue subscribes with `RawMessageDelivery: true`, so it holds the same `marque.queue.v1` body either way. Subscribe your own queues with raw delivery too.

JSON lines keep working next to this, but both record the same requests. **Use one of them as the source for your counts**, or you count everything twice.

### Set it up

These steps are for a collector, the default. For PostHog, follow [Deliver to PostHog](#deliver-to-posthog) instead of steps 1 and 2.

You need a collector that stores an event before it answers `200`, `201`, or `204`, echoes the `Idempotency-Key` header, and drops repeats by that key. [`examples/analytics-collector/`](../../examples/analytics-collector/) is a small one. [What counts as delivered](../../analytics/README.md#what-counts-as-delivered) has the rules.

1. Store the collector's bearer token in Secrets Manager. The secret must be the plain token: not JSON, and with no newline at the end. `printf %s` and `tr -d '\n'` keep one out.

   ```sh
   (umask 077; openssl rand -hex 32 | tr -d '\n' > collector-token)   # or: printf %s "$TOKEN" > collector-token
   SECRET_ARN=$(aws secretsmanager create-secret --name marque/collector-token \
     --secret-string file://collector-token --query ARN --output text)
   # Give the same token to your collector, then delete the file.
   ```

2. Deploy with the secret's ARN. The token itself never appears in a parameter, the template, or an environment variable.

   ```sh
   sam deploy --template-file dist/template.yaml --stack-name marque \
     --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND --resolve-s3 \
     --parameter-overrides 'SiteOriginDomain=origin.example.com' 'ExistingDistributionId=E1234567890ABC' \
       'AnalyticsDurable=true' \
       'AnalyticsCollectorUrl=https://collector.example.com/v1/events' \
       "AnalyticsCollectorTokenSecretArn=$SECRET_ARN"
   ```

   Add `'AnalyticsDurableTransport=sns'` for the fan-out. The template's `Rules` refuse `AnalyticsDurable=true` unless both the collector URL and the secret ARN are set, or if any `AnalyticsPostHog*` parameter is.

3. Create a CloudWatch alarm on `ApproximateNumberOfMessagesVisible` above 0 for `AnalyticsDeadLetterQueue`, and for `AnalyticsSubscriptionDeadLetterQueue` with SNS. The stack does not create one.

| Parameter | Default | Meaning |
| --- | --- | --- |
| `AnalyticsDurable` | `false` | `true` creates the queues, the consumer, and their permissions |
| `AnalyticsDurableTransport` | `sqs` | `sqs` or `sns` |
| `AnalyticsDestination` | `collector` | `collector` or `posthog` |
| `AnalyticsCollectorUrl` | | Required for `collector`. `https://`, without credentials |
| `AnalyticsCollectorTokenSecretArn` | | Required for `collector`. Full ARN of the secret |
| `AnalyticsPostHogHost` | | Required for `posthog`. `https://us.i.posthog.com`, `https://eu.i.posthog.com` or your own |
| `AnalyticsPostHogSiteId` | | Required for `posthog`. An ID you choose, such as `example.com` |
| `AnalyticsPostHogTokenSecretArn` | | Required for `posthog`. Full ARN of the secret |
| `AnalyticsEnqueueTimeoutMs` | 1000 | Longest a page waits for the queue, 50 to 3000 |
| `AnalyticsQueueVisibilityTimeoutSeconds` | 180 | Wait before a failed event is retried. At least 180, because AWS recommends six times the consumer's 30-second timeout |
| `AnalyticsQueueMaxReceiveCount` | 5 | Receives before an event goes to the dead-letter queue |
| `AnalyticsQueueRetentionSeconds`, `AnalyticsDlqRetentionSeconds` | 4 days, 14 days | SQS counts both from when the event was first queued |
| `AnalyticsConsumerBatchSize` | 10 | Most events per consumer invocation, 1 to 10 |

With the defaults, an event that keeps failing reaches the dead-letter queue after about 15 minutes. Raise the visibility timeout or the receive count if your collector can be down for longer and you do not want to redrive.

In this stack, the visibility timeout alone sets when SQS delivers a failed event again: the collector's `Retry-After` does not change it. If you build your own consumer with `createConsumerHandler()`, `changeVisibility` can set a delay for each event. See [the contract](lambda-url-v2.contract.md#consumer).

### Deliver to PostHog

With `AnalyticsDestination=posthog`, the consumer sends each event straight to PostHog's capture endpoint. You run no collector, and the reader, the queues, and both transports stay the same. [POSTHOG.md](../../analytics/POSTHOG.md) describes the events, the dashboard, and privacy.

1. In AWS Secrets Manager, save the project token (usually `phc_...`) as plain text without a trailing newline. Set `SECRET_ARN` in your shell to the full ARN of that secret. The consumer rejects a personal API key (`phx_...`), a JSON object, an array or a quoted string as `invalid_token` before sending anything.

2. Deploy to staging with the ingestion host for your project's region. The example uses PostHog US. Specify the host explicitly for every region.

   ```sh
   sam deploy --template-file dist/template.yaml --stack-name marque \
     --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND --resolve-s3 \
     --parameter-overrides 'SiteOriginDomain=origin.example.com' 'ExistingDistributionId=E1234567890ABC' \
       'AnalyticsDurable=true' 'AnalyticsDestination=posthog' 'AnalyticsEnv=test' \
       'AnalyticsPostHogHost=https://us.i.posthog.com' \
       'AnalyticsPostHogSiteId=example.com' \
       "AnalyticsPostHogTokenSecretArn=$SECRET_ARN"
   ```

3. Create the dead-letter alarm from step 3 above. This consumer sends no `marque_worker_heartbeat`, so build the dashboard with `--no-worker-health`.
4. **Verify delivery in the intended project before rollout.** Set `AnalyticsEnv=test` on staging. Send one reader request and find the corresponding `marque_reader_response` in PostHog with the expected `marque_site` and `marque_is_test=true`. Repeat after changing the token or host. [An intake acknowledgement](../../analytics/POSTHOG.md#what-this-cannot-tell-you) can empty the queue even if a valid-looking token points to the wrong project. The dead-letter alarm cannot detect this.

| Setup | Parameters | Where events go |
| --- | --- | --- |
| Off (default) | `AnalyticsDurable=false`, whatever the others are | Nowhere, or JSON lines with `AnalyticsJson=true` |
| Collector | `AnalyticsDurable=true` | SQS, or SNS and SQS, then your collector |
| PostHog | `AnalyticsDurable=true`, `AnalyticsDestination=posthog` | SQS, or SNS and SQS, then PostHog |

- **Choose one destination.** Deployment fails if a required setting is missing or if you supply settings for both destinations. If the variables conflict later, the consumer logs `config_invalid` and leaves the events in the queue for retry. It never falls back to the other destination. To feed both, use `AnalyticsDurableTransport=sns` and subscribe a queue and consumer of your own.
- **SQS handles retries by default.** The consumer makes one PostHog request of at most 3 seconds per receive. After `AnalyticsQueueMaxReceiveCount` failed receives, SQS moves the event to the dead-letter queue. Setting `MARQUE_ANALYTICS_HTTP_MAX_RETRIES` on the consumer adds attempts within a receive. The collector keeps its default of one such retry.
- **Retries keep the original event ID.** The PostHog `uuid` comes from the stored event key. Retries, SQS copies and redrives reuse it. PostHog merges duplicates in the background when the event name, date and `distinct_id` also match. You may see duplicates in recent counts. The site ID is part of `distinct_id`, so keep `AnalyticsPostHogSiteId`, the host and the project unchanged until you drain both the queue and its dead letters.
- **Separate test and production events.** The consumer sends both kinds. Events carry the reader's `AnalyticsEnv` as `marque_environment`, and `marque_is_test` is true for `test`. Use `AnalyticsEnv=test` on staging and a separate PostHog project when available. Use `AnalyticsEnv=production` for live traffic.
- **Event sources.** The reader can send responses, [agent observations](#opt-in-agent-routing) and [action exposures](#count-the-actions-that-readers-see). Your site records the other stages. See [how to send them to the same project](../../integration/ACTION_HANDOFF.md#what-the-numbers-mean).

#### Switch destinations

The queue does not know which destination an event was meant for, so whatever is still in it goes to the new one. An event the old destination stored, but did not confirm in time, would then be counted in both. Drain first:

1. Follow steps 1 to 4 of [Drain before you turn it off](#drain-before-you-turn-it-off-or-delete-the-stack).
2. Deploy with the new destination's parameters. CloudFormation remembers the old ones, so clear them explicitly when switching to PostHog with `'AnalyticsDestination=posthog' 'AnalyticsCollectorUrl=""' 'AnalyticsCollectorTokenSecretArn=""'`.
3. If the reader function still has the temporary `MARQUE_ANALYTICS_ENABLED=false` override, remove it in the Lambda console.
4. Send one reader request, and look for the event at the new destination.

To go back, do the same with `'AnalyticsDestination=collector'`, the collector's two parameters, and `'AnalyticsPostHogHost=""' 'AnalyticsPostHogSiteId=""' 'AnalyticsPostHogTokenSecretArn=""'`. The queues stay in place either way. To stop at once, deploy with `AnalyticsDurable=false`, which needs no other change. Events still queued then wait in the old queues, as [described below](#drain-before-you-turn-it-off-or-delete-the-stack).

Upgrading an existing stack changes nothing: `AnalyticsDestination` is `collector` until you set it. Before you return to a Marque version without this option, switch back to the collector.

### What the page waits for

Lambda freezes once a response is returned, so the reader waits for SQS or SNS to confirm the event first. The page is already finished by then, and nothing the queue does can change it.

- The wait ends after `AnalyticsEnqueueTimeoutMs`, or 250 ms before the Lambda timeout if that comes first (`minRemainingMs`). With less time than that left, the page is returned at once.
- This is one wait for the whole request. With `ActionIds`, the events of a page are sent at the same time and share it, so more actions do not make it longer.
- The first event in a new Lambda environment also loads the AWS SDK and opens a connection, within the same limit. That event can be lost if the limit is too low. We have not measured this on AWS: watch for `queue_timeout` in the log before you lower the limit.
- **An event that could not be queued is lost.** Durability starts when SQS or SNS confirms.

Each lost event, including a lost action event, writes one JSON line to the reader's stderr, and so to its log group:

```json
{"source":"marque-aws-reader","level":"error","code":"analytics_enqueue_failed","driver":"sqs","reason":"queue_timeout","retryable":true,"timedOut":true,"attempts":1}
```

The consumer writes one line for each batch with a failure, and nothing for a clean one:

```json
{"source":"marque-analytics-consumer","level":"error","code":"delivery_failed","total":10,"delivered":8,"failed":2,"retried":2,"deferred":0,"deadLettered":0,"reasons":{"server_error":2}}
```

Both lines hold fixed codes and counts only: no page, URL, ARN, token, key, message ID, or error text.

| Consumer `code` or `reasons` entry | What to do |
| --- | --- |
| `auth_failed` | The collector or PostHog refused the token. Update the secret. The consumer reads it again by itself, with no deployment |
| `secret_unavailable` | Secrets Manager could not be read. Check the ARN and the KMS key |
| `missing_token`, `invalid_token` | The secret is empty, or is not the plain token. Look for a trailing newline or JSON |
| `unconfirmed_ack` | The endpoint answered `2xx` without echoing the `Idempotency-Key`, or without PostHog's own confirmation. Check the URL or host |
| `quota_limited` | Your PostHog project is over its event quota. Raise it, then redrive |
| `config_invalid` | A variable is missing (`missing` names it), belongs to the other destination (`conflicting` names it), or is invalid |

In every one of these cases the events stay in the queue. Delivery is at least once: a repeat carries the same `Idempotency-Key`, or the same `uuid` in PostHog, so your collector must remember keys for as long as an event can be redelivered, dead-letter retention included.

### Permissions

Each function has one statement for each thing it uses, scoped to one resource. There are no wildcards.

| Role | Allowed | On |
| --- | --- | --- |
| Reader, `sqs` | `sqs:SendMessage` | `AnalyticsQueue` |
| Reader, `sns` | `sns:Publish` | `AnalyticsTopic` |
| Consumer | `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:GetQueueAttributes` | `AnalyticsQueue` |
| Consumer | `secretsmanager:GetSecretValue` | The one secret of `AnalyticsDestination` |
| SNS | `sqs:SendMessage`, only from this topic and account | `AnalyticsQueue` and `AnalyticsSubscriptionDeadLetterQueue` |

The template declares the event source mapping itself. A SAM `Events:` trigger would attach a managed policy that can read and delete from every queue in the account.

If your secret uses a customer managed KMS key, also allow the consumer's role `kms:Decrypt` on that key. The stack does not grant it.

### Recover dead letters

Fix the cause first: the consumer's log line names it. Look at a few events without removing them, then move everything back:

```sh
output() { aws cloudformation describe-stacks --stack-name marque --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
aws sqs receive-message --queue-url "$(output AnalyticsDeadLetterQueueUrl)" --max-number-of-messages 10 --visibility-timeout 0
aws sqs start-message-move-task --source-arn "$(output AnalyticsDeadLetterQueueArn)"
```

A message that is not a valid `marque.queue.v1` envelope can never be delivered. Delete it instead, or it comes straight back.

`start-message-move-task` works only for the dead-letter queue of another SQS queue, so it refuses `AnalyticsSubscriptionDeadLetterQueue`. Copy those events, after checking that `AnalyticsQueuePolicy` still lets the topic send:

```sh
move() {   # move <from-queue-url> <to-queue-url>; needs jq
  while M=$(aws sqs receive-message --queue-url "$1" --wait-time-seconds 5 --query 'Messages[0]' --output json) && [ -n "$M" ] && [ "$M" != null ]; do
    aws sqs send-message --queue-url "$2" --message-body "$(jq -r .Body <<<"$M")" >/dev/null || return 1
    aws sqs delete-message --queue-url "$1" --receipt-handle "$(jq -r .ReceiptHandle <<<"$M")" || return 1
  done
}
move "$(output AnalyticsSubscriptionDeadLetterQueueUrl)" "$(output AnalyticsQueueUrl)"
```

If a copy stops halfway, run it again. An event that was copied twice keeps its key, so the collector stores it once, and PostHog merges the two.

### Drain before you turn it off or delete the stack

`AnalyticsDurable=false`, `sam delete`, and any change that replaces a queue keep the old queues and the events in them (`DeletionPolicy: RetainExceptOnCreate`, `UpdateReplacePolicy: Retain`). The consumer is deleted, though, so **nothing delivers those events any more**, and SQS drops them when their retention ends. Drain first.

1. Note the outputs `AnalyticsQueueUrl`, `AnalyticsDeadLetterQueueUrl`, and, with SNS, `AnalyticsSubscriptionDeadLetterQueueUrl`. They disappear with the resources.
2. Stop new events. Set the environment variable `MARQUE_ANALYTICS_ENABLED=false` on the reader function in the Lambda console, and keep its other variables. This also stops the JSON lines. Pages are served as before.
3. Recover the dead letters as above, or decide to lose them.
4. Wait until all three counts are 0 for every queue. They are approximate, so check again after a few minutes.

   ```sh
   aws sqs get-queue-attributes --queue-url '<queue-url>' --attribute-names \
     ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible ApproximateNumberOfMessagesDelayed
   ```

5. Deploy with `AnalyticsDurable=false`, or delete the stack. A deploy also resets the variable from step 2.
6. Delete each empty queue: `aws sqs delete-queue --queue-url '<queue-url>'`. This cannot be undone.

If you skipped the drain, the events are still in the retained queues until their retention ends. Turning durable analytics on again creates new, empty queues, so use `move` to copy the old events into the new `AnalyticsQueue`.

## Rollback

Every step reverses cleanly with no cache invalidation because nothing Marque served was shared-cached. With durable analytics on, [drain its queues](#drain-before-you-turn-it-off-or-delete-the-stack) before you delete the stack.

- For the fastest rollback on option A, detach the `viewer-request` function association from the Marque behaviors so all traffic goes to your site origin.
- For a full rollback on option A, delete the Marque exact-path behaviors (reverting those paths to `DefaultCacheBehavior`), remove origin `marque-reader-lambda`, and run `sam delete --stack-name marque`.
- For option B, run `sam delete --stack-name marque-test` or `aws cloudformation delete-stack --stack-name marque-test`.
- To stop only durable analytics, deploy with `AnalyticsDurable=false`. To go from PostHog back to your collector, [switch destinations](#switch-destinations).
- To remove only the [site actions](#turn-them-off), deploy with `SiteActions=false`.
- To turn off only the [page cache](#turn-the-cache-off) and its preloaded pages, deploy with `ReaderCache=false`.
- For a bad Lambda release, redeploy the previous zip or template. The functions hold no state besides the optional page cache, which is only in the memory of a running instance.

## Architecture and request rules

```
viewer ─► CloudFront exact-path behavior (all methods, CachingDisabled, AllViewerExceptHostHeader)
           viewer-request function overwrites x-marque-variant = reader | observe | origin
             reader and observe (eligible GET only; observe needs --observe-agents) call cf.selectRequestOriginById("marque-reader-lambda")
             ├─► origin -> site origin (Host: SiteOriginDomain), cookies/headers/query/method intact
             └─► reader, observe -> OAC SigV4 -> AWS_IAM Function URL -> Lambda (Host: Function URL domain)
                   Lambda re-checks eligibility, GETs fixed site origin with
                   x-marque-origin-fetch: 1, runs core.optimize() (never for observe), returns
                   Cache-Control: private, no-store and Vary: Accept-Encoding, User-Agent
viewer ─► DefaultCacheBehavior (*) -> site origin (no Marque function, existing settings)
```

- **Regional Lambda for body access.** CloudFront Functions and Lambda@Edge response triggers cannot read origin response bodies. A regional Lambda fetches the approved origin itself and scales to zero while idle.
- **Reader memory and CPU.** The stack parameter `ReaderMemorySize` sets the reader Lambda's memory: 256 MB by default, or any whole number from 128 to 10240 that your account and region support. It changes neither the consumer Lambda nor any environment variable. Lambda allocates CPU in proportion to memory, so if your pages are large, try a few sizes and compare `processingUs` ([analytics](#opt-in-response-analytics) with `Metrics=true`) and `Duration` in Lambda's `REPORT` log line with the cost in GB-seconds, memory × billed duration. More memory can cut the time when processing dominates. When waiting for your origin dominates, it mostly raises the GB-seconds.
- **No shared cache on enrolled paths.** `Managed-CachingDisabled` prevents browser and reader responses from mixing in either order. Every OAC Lambda response also returns `Cache-Control: private, no-store`, including unoptimized fallbacks, so even a custom cache policy partitioned by `x-marque-variant` keeps the `reader` and `observe` partitions empty.
- **Optional page cache.** With [`ReaderCache=true`](#opt-in-page-cache), optimized pages stay in the memory of the Lambda instance that made them. The cache is asked only after every check below has let a request through, and CloudFront still stores nothing.
- **Reserved headers.** A compact page never carries your origin's own response headers whose names start with `x-marque-` or `x-lab-`. A page that is passed on unchanged keeps them.
- **Reader eligibility.** The viewer-request function routes to `reader` only when the request is a `GET` on an exact case-sensitive enrolled path, carries an empty query string (bare `?` counts as empty in both layers), matches `core.isReader`, has no cookies, no `Authorization` or `Proxy-Authorization`, none of `core.UNSAFE_REQUEST_HEADERS` (including preview, bypass, and the 7 Next.js/RSC headers read from core at build time), none of the conditional headers below, no `x-marque-origin-fetch` loop guard, and a well-formed `Cache-Control` without a `no-transform` directive. [Agent routing](#opt-in-agent-routing) replaces only the `core.isReader` condition. Any exception or malformed header falls back to `origin`.
- **Conditional requests.** A request with `If-Match`, `If-None-Match`, `If-Modified-Since`, or `If-Unmodified-Since` is never optimized, because a compact copy has no `ETag` or `Last-Modified` of its own. The viewer-request function sends it straight to your site origin, which answers `304`, `412`, or the full page. If one reaches the Lambda anyway, the Lambda passes it through with those four headers and returns your origin's answer. It never sends them on a request it may optimize.
- **Credential isolation.** Because OAC (`always`) replaces viewer `Authorization` with SigV4, the viewer-request function routes every credentialed request to your site origin before signing. For `AWS_IAM` Function URLs, Lambda validates SigV4, strips `Authorization`, and populates `requestContext.authorizer.iam`. `handler.mjs` accepts service auth only when `authorizer.iam` carries an identity and `Authorization` is absent (or `AWS4-HMAC-SHA256 ...` from a local proxy). Outbound origin fetches copy only `accept` and `accept-language` (plus the conditional headers on a pass-through), set `user-agent: Marque-Origin-Fetch/1`, `accept-encoding: identity`, and `x-marque-origin-fetch: 1`, and strip all cookies, credentials, and `x-amz-*` headers.
- **Fixed origin and loop guard.** The Lambda fetches `MARQUE_ORIGIN_BASE_URL` plus the enrolled path, rejecting loopback addresses, IP literals, and its own Function URL host. `x-marque-origin-fetch` forces `origin` if requests ever loop back through CloudFront.
- **Compressed origins.** `fetch()` decodes gzip, deflate, br, and zstd. Decoded or rewritten bodies drop `Content-Encoding`, while raw undecoded pass-through bodies keep `Content-Encoding` and return base64-encoded bytes untouched.
- **Size limits.** `MaxResponseBytes` caps at 4,500,000 (`MAX_RESPONSE_BYTES_LIMIT`), and `handler.mjs` caps the serialized JSON Function URL envelope at 6,000,000 bytes. Ineligible responses or HTML between core's 2 MiB limit and `MaxResponseBytes` return the untouched origin body marked `private, no-store` behind OAC. Larger bodies or envelopes return `502 response-too-large` (`private, no-store`). Config errors, timeouts, and upstream failures return `private, no-store` errors documented in [`lambda-url-v2.contract.md`](lambda-url-v2.contract.md).

## Unverified live AWS checks

Everything above is verified offline against models built from AWS documentation and has not yet been tested on a live AWS account. Check these points on your first live deploy: the first seven for every stack, 8 to 12 only with `AnalyticsDurable=true`, 13 with [agent routing](#opt-in-agent-routing), 14 with [site actions](#opt-in-site-actions), 15 and 16 with the [page cache](#opt-in-page-cache), and 17 with [PostHog](#deliver-to-posthog).

1. Confirm the exact `requestContext.authorizer.iam` fields Lambda populates for OAC-signed calls (the handler requires any one non-empty field among `accountId`, `userArn`, `callerId`, `callerIdentity`, `userId`, or `accessKey`).
2. Confirm whether Lambda strips `x-amz-date`, `x-amz-content-sha256`, and `x-amz-security-token` alongside `authorization` (the handler never relays them upstream either way).
3. Run the alternating `GET` smoke test to confirm `selectRequestOriginById` with a Lambda Function URL origin, OAC, and `Managed-AllViewerExceptHostHeader` delivers the expected `Host`, `Cache-Control`, and `Vary` headers.
4. Check `InvokedViaFunctionUrl: true` on the `lambda:InvokeFunction` permission, and remove that single line if your region or CloudFormation tooling rejects it (the permission stays scoped to your distribution `SourceArn`).
5. If enrolling `/` on a distribution using `DefaultRootObject`, run alternating `GET /` requests to confirm readers hit the Lambda and browsers hit the site origin.
6. Confirm your origin's bot rules allow `User-Agent: Marque-Origin-Fetch/1`.
7. If you turn on analytics, confirm that each event appears in CloudWatch Logs as its own bare JSON line with no prefix, and that the `filter-log-events` and Logs Insights queries above return it.
8. Confirm that `AnalyticsDurable=true` deploys and deletes cleanly in both transports, that the `Rules` refuse it without a collector URL or secret ARN, and that the three queues are retained afterwards.
9. Send one reader request and confirm the event reaches your collector. Then check the first request after a cold start: compare the page's latency with the reader's log, and raise `AnalyticsEnqueueTimeoutMs` if you see `queue_timeout`.
10. Confirm that the consumer reads the secret through the runtime's own SDK, and that it picks up a rotated token without a deployment.
11. Stop the collector and confirm that events return to the queue one by one (`ReportBatchItemFailures`), reach `AnalyticsDeadLetterQueue` after the last receive, and arrive once after `start-message-move-task`.
12. With SNS, confirm that a message in `AnalyticsQueue` is the bare `marque.queue.v1` body, and remove `AnalyticsQueuePolicy` on a test stack to confirm that `AnalyticsSubscriptionDeadLetterQueue` gets the same bare body.
13. With `--observe-agents` or `--markdown-by-accept`, check the function's `ComputeUtilization` metric in CloudWatch, because it runs more code. Then confirm that a page load in Chrome, Safari, and Firefox does not add a Lambda invocation, and that `GPTBot/1.0` with `--observe-agents` does.
14. With `--actions`, confirm that `sam deploy` uploads `marque.actions.json` with the function, that a reader's copy of the page has the form while a browser's does not, that the form's endpoint answers without invoking the Lambda, and that `SiteActions=false` removes the form.
15. With `ReaderCache=true` and `TimingSampleRate=1`, request a page twice as a reader and confirm that the second line says `hit` or `revalidated`, that your origin answers the Lambda's `If-None-Match` with `304`, and that `Max Memory Used` stays well below `ReaderMemorySize`.
16. With `--preload`, confirm that `sam deploy` uploads `marque.preload.json` with the function, that the first request after a cold start says `"preloaded":true`, and that no `preload_rejected` line appears. Compare `Init Duration` and the first `Duration` with those of a build without it.
17. With `AnalyticsDestination=posthog`, confirm that the stack refuses a nonempty collector parameter and that `'AnalyticsCollectorUrl=""'` clears it. [Verify receipt in the intended project](#deliver-to-posthog). On an isolated test stack, a malformed project secret should log `invalid_token` and leave the event queued. Restore the correct token, redrive if necessary and confirm the event in PostHog.
