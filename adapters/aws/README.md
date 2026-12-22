# Marque on AWS

This adapter serves Marque's compact HTML to user-initiated AI retrieval readers (`ChatGPT-User`, `Claude-User`, `Perplexity-User`) on a site behind Amazon CloudFront. Browsers, hosted interactive browsers, search and indexing crawlers, and model training crawlers receive your origin page unchanged. All matching and HTML rewriting come from [`core/`](../../core/README.md).

- Exact, reviewed public paths only
- `User-Agent` treated as an unverified format hint (see [`core/README.md`](../../core/README.md#user-agents))
- Fallback to the original page on any ambiguity
- Rewritten responses marked `Cache-Control: private, no-store` so shared caches never store them

Marque is licensed `AGPL-3.0-only`. `dist/marque-lambda.zip` bundles the repo root `LICENSE` at the zip root next to unmodified JavaScript source (`handler.mjs`, `package.json`, `core/*.mjs`, `analytics/*.mjs`). The build fails if `LICENSE` is missing.

Nothing runs continuously. The stack deploys one `cloudfront-js-2.0` viewer-request function and one on-demand arm64 Lambda (`nodejs22.x` or `nodejs24.x`) behind an `AWS_IAM` Function URL restricted to CloudFront Origin Access Control (OAC). There is no ECS, EC2, API Gateway, VPC/NAT, WAF, provisioned concurrency, or custom cache policy.

## Enrolled behavior and the `Host` constraint

Before enrolling a page, run the raw-response check in [`core/README.md`](../../core/README.md#checking-a-page-before-enrolling) to verify its facts exist in pre-hydration HTML without CSS-hidden price conflicts.

Each enrolled path gets one exact-path CloudFront behavior configured with all 7 HTTP methods, `Managed-CachingDisabled`, `Managed-AllViewerExceptHostHeader`, and the Marque `viewer-request` function. That function sends only eligible reader `GET` requests to the Lambda. Every other request on that path reaches your site origin with cookies, `Authorization`, query string, Next.js/RSC headers, CORS `OPTIONS`, and `POST` intact, with nothing shared-cached on enrolled paths.

On enrolled paths, `Host` is always set to the origin's own domain (never the viewer's domain).

- Your site origin receives `Host: <SiteOriginDomain>`.
- The Lambda receives `Host: <function-url-domain>`.

CloudFront binds origin request policies to the behavior (never per origin), and a Lambda Function URL rejects a foreign `Host`, so one behavior cannot forward the viewer `Host` to both origins. A site that requires the viewer `Host` header on an enrolled path is unsupported by this topology, with no silent fallback. Keep such pages off the enrolled list. Unenrolled paths keep your existing `DefaultCacheBehavior`.

| File | Purpose |
| --- | --- |
| [`template.yaml`](template.yaml) | SAM/CloudFormation source template with placeholders rendered by the build |
| [`parameters.example.json`](parameters.example.json) | Sample parameters for a standalone test stack (no secrets or real hosts) |
| [`scripts/build.mjs`](scripts/build.mjs) | Local build and packager using Node 22+ and `/usr/bin/zip` only |
| [`cloudfront-viewer-request.mjs`](cloudfront-viewer-request.mjs) | Generates viewer-request code with reader regex and unsafe headers read from core |
| [`handler.mjs`](handler.mjs) | Lambda Function URL payload 2.0 handler (see [`lambda-url-v2.contract.md`](lambda-url-v2.contract.md)) |
| `*.fixtures.mjs`, `*.test.mjs` | Contract suites and package end-to-end suite ([`e2e-package.test.mjs`](e2e-package.test.mjs)) |

## Build, package, and test locally

Everything below runs offline with zero AWS credentials.

```sh
cd adapters/aws
npm run build                                                # writes dist/ (same as npm run package)
npm run build -- --public-paths '["/pricing","/docs/api"]'   # custom enrolled paths in one command
npm test                                                     # builds into a temp dir, needs no dist/
npm run verify                                               # builds dist/, then runs tests
```

The build renders `dist/template.yaml` from a single list of public paths covering the `PublicPaths` parameter (`Default` and its single `AllowedValues` entry so mismatched deploys fail), one exact-path `CacheBehaviors` entry per path, and the inlined `FunctionCode`. You never hand-edit `template.yaml` to change enrolled paths.

Before touching `dist/`, the build rejects wildcards (`*`), `\`, `//`, `?`, `#`, `%`, whitespace, control characters, dot segments, duplicates, and paths longer than 255 characters (CloudFront's `PathPattern` limit). `/` and `/docs/api` are valid. CloudFront allows 25 cache behaviors per distribution by default.

Keep `--stack-name` at 42 characters or fewer so `${AWS::StackName}-marque-viewer-request` and `${AWS::StackName}-marque-lambda-oac` stay within CloudFront's 64-character name limit.

| Artifact in `dist/` | Description |
| --- | --- |
| `cloudfront-viewer-request.js` | Generated function code (fails the build above 10,240 bytes or outside `cloudfront-js-2.0`) |
| `lambda/` | SAM `CodeUri` containing `handler.mjs`, `LICENSE`, `package.json` (`AGPL-3.0-only`, `#marque/core` and `#marque/analytics` imports map), and the runtime `core/*.mjs` and `analytics/*.mjs` modules |
| `marque-lambda.zip` | Same files at the zip root (`Handler: handler.handler`), byte-for-byte reproducible via fixed mtimes and `zip -X`, independent of path config |
| `template.yaml` | Self-contained, deployable SAM/CloudFormation template |

The end-to-end suite builds into fresh temporary directories outside the checkout, unzips `marque-lambda.zip`, proves via a module resolve hook that every import stays inside the extracted directory, reruns the Lambda contract suite against the extracted handler, and drives viewer requests through the generated CloudFront Function, a CloudFront simulator configured from the rendered template's behaviors, OAC/`AWS_IAM`, the extracted Lambda, and the Kestrel origin (`integration/site/origin.mjs`).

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
2. **Add one behavior per enrolled path** matching the entries rendered in `dist/template.yaml`, using the exact path as `PathPattern`, your site origin as target, `redirect-to-https`, all 7 methods, `Managed-CachingDisabled` (`4135ea2d-6df8-44a3-9df3-4b5a84be39ad`), `Managed-AllViewerExceptHostHeader` (`b689b0a8-53d0-40ab-baf2-68738e2966ac`), and `CloudFrontFunctionArn` on `viewer-request`. Place these behaviors ahead of any broader matching pattern.

If you enroll `/` on a distribution with `DefaultRootObject` set (such as `index.html`), verify live that CloudFront's root-object mapping does not rewrite `/` before the behavior or function matches it. Set `SiteOriginDomain` to the same HTTPS origin your distribution already calls.

## Deploy option B for a standalone test stack

Leave `ExistingDistributionId` empty to create a separate `*.cloudfront.net` distribution in front of your HTTPS origin without touching production DNS or certificates.

`SiteHostHeader` defaults to `origin` (`Managed-AllViewerExceptHostHeader` on non-enrolled paths) because your origin holds no TLS certificate for `*.cloudfront.net`. Switch `SiteHostHeader` to `viewer` (`Managed-AllViewer`) only when serving your real custom domain.

```sh
cd adapters/aws && npm run verify
cp parameters.example.json parameters.json   # set SiteOriginDomain to your HTTPS origin
# parameters.example.json omits PublicPaths so the rendered template's pinned Default applies.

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

## Opt-in response analytics

Analytics answers one question: when an assistant fetched an enrolled page for a person, did it get the compact copy? It is off by default. Turn it on with a stack parameter:

```sh
sam deploy ... --parameter-overrides 'SiteOriginDomain=origin.example.com' 'AnalyticsJson=true'
```

The Lambda then writes one `marque.response.v1` JSON line per counted request to its log group. Responses do not change and never wait for the log write. Delivery is best effort: a line can arrive late or be lost if Lambda freezes or stops the environment first, so treat counts as estimates.

```json
{"schema":"marque.response.v1","ts":"2026-12-21T17:51:16Z","environment":"production","adapter":"aws","page":"/pricing","reader":"Claude-User","result":"compact","reason":"optimized","htmlBytesBefore":6412,"htmlBytesAfter":2345}
```

| Parameter | Lambda variable | Effect |
| --- | --- | --- |
| `AnalyticsJson` | `MARQUE_ANALYTICS_JSON` | `true` writes the JSON lines. Default `false`. |
| `AnalyticsEnv` | `MARQUE_ANALYTICS_ENV` | `production` (default) or `test`. Use `test` on staging, because smoke tests send real reader requests. |
| `AnalyticsPageAliases` | `MARQUE_ANALYTICS_PAGE_ALIASES` | JSON object from enrolled path to page ID, such as `{"/pricing":"pricing"}`. Invalid JSON and invalid aliases are ignored. |

Setting `MARQUE_ANALYTICS_ENABLED=false` on the function also turns the lines off.

### What is counted

| Result | Meaning |
| --- | --- |
| `compact` | The reader got the compact HTML. |
| `original` | The reader got your origin's response unoptimized. `reason` says why, for example `no_change` or `cache_control_forbidden`. |
| `error` | Your origin answered `4xx` or `5xx`, the fetch to it failed or timed out, or the response was over a [size limit](#architecture-and-request-rules) (`too_large`). |

**Only requests that reach the Lambda are counted.** The CloudFront function sends browsers, crawlers, `HEAD`, and any reader request with cookies, credentials, a query string, or another bypass header straight to your site, so none of those appear. Compact share, `compact / (compact + original)`, therefore covers eligible reader requests, not all reader traffic. Requests the Lambda rejects before contacting your origin, such as an unsigned call, are not counted either.

A path containing `<`, `>`, `"`, a backtick, or non-ASCII characters is not a safe page ID, so its requests are not counted even with an alias.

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

A custom handler can pass `analytics` to `createHandler()`: a function that receives each event, or an options object (`onEvent`, `sinks`, `jsonLog`, `pageAliases`, `environment`). `writeLine` replaces the stdout writer. Responses never wait for a sink, and Lambda can freeze as soon as the response is sent, so delivery is best effort. Prefer the JSON lines to a sink that makes its own network call, which has more time to be cut off.

## Rollback

Every step reverses cleanly with no cache invalidation because nothing Marque served was shared-cached.

- For the fastest rollback on option A, detach the `viewer-request` function association from the Marque behaviors so all traffic goes to your site origin.
- For a full rollback on option A, delete the Marque exact-path behaviors (reverting those paths to `DefaultCacheBehavior`), remove origin `marque-reader-lambda`, and run `sam delete --stack-name marque`.
- For option B, run `sam delete --stack-name marque-test` or `aws cloudformation delete-stack --stack-name marque-test`.
- For a bad Lambda release, redeploy the previous zip or template because the function holds no state.

## Architecture and request rules

```
viewer ─► CloudFront exact-path behavior (all methods, CachingDisabled, AllViewerExceptHostHeader)
           viewer-request function overwrites x-marque-variant = reader | origin
             reader (eligible GET only) calls cf.selectRequestOriginById("marque-reader-lambda")
             ├─► origin -> site origin (Host: SiteOriginDomain), cookies/headers/query/method intact
             └─► reader -> OAC SigV4 -> AWS_IAM Function URL -> Lambda (Host: Function URL domain)
                   Lambda re-checks eligibility, GETs fixed site origin with
                   x-marque-origin-fetch: 1, runs core.optimize(), returns
                   Cache-Control: private, no-store and Vary: Accept-Encoding, User-Agent
viewer ─► DefaultCacheBehavior (*) -> site origin (no Marque function, existing settings)
```

- **Regional Lambda for body access.** CloudFront Functions and Lambda@Edge response triggers cannot read origin response bodies. A regional Lambda fetches the approved origin itself and scales to zero while idle.
- **No shared cache on enrolled paths.** `Managed-CachingDisabled` prevents browser and reader responses from mixing in either order. Every OAC Lambda response also returns `Cache-Control: private, no-store`, including unoptimized fallbacks, so even a custom cache policy partitioned by `x-marque-variant` keeps the reader partition empty.
- **Reader eligibility.** The viewer-request function routes to `reader` only when the request is a `GET` on an exact case-sensitive enrolled path, carries an empty query string (bare `?` counts as empty in both layers), matches `core.isReader`, has no cookies, no `Authorization` or `Proxy-Authorization`, none of `core.UNSAFE_REQUEST_HEADERS` (including preview, bypass, and the 7 Next.js/RSC headers read from core at build time), no `x-marque-origin-fetch` loop guard, and a well-formed `Cache-Control` without a `no-transform` directive. Any exception or malformed header falls back to `origin`.
- **Credential isolation.** Because OAC (`always`) replaces viewer `Authorization` with SigV4, the viewer-request function routes every credentialed request to your site origin before signing. For `AWS_IAM` Function URLs, Lambda validates SigV4, strips `Authorization`, and populates `requestContext.authorizer.iam`. `handler.mjs` accepts service auth only when `authorizer.iam` carries an identity and `Authorization` is absent (or `AWS4-HMAC-SHA256 ...` from a local proxy). Outbound origin fetches copy only `accept` and `accept-language`, set `user-agent: Marque-Origin-Fetch/1`, `accept-encoding: identity`, and `x-marque-origin-fetch: 1`, and strip all cookies, credentials, and `x-amz-*` headers.
- **Fixed origin and loop guard.** The Lambda fetches `MARQUE_ORIGIN_BASE_URL` plus the enrolled path, rejecting loopback addresses, IP literals, and its own Function URL host. `x-marque-origin-fetch` forces `origin` if requests ever loop back through CloudFront.
- **Compressed origins.** `fetch()` decodes gzip, deflate, br, and zstd. Decoded or rewritten bodies drop `Content-Encoding`, while raw undecoded pass-through bodies keep `Content-Encoding` and return base64-encoded bytes untouched.
- **Size limits.** `MaxResponseBytes` caps at 4,500,000 (`MAX_RESPONSE_BYTES_LIMIT`), and `handler.mjs` caps the serialized JSON Function URL envelope at 6,000,000 bytes. Ineligible responses or HTML between core's 1 MiB limit and `MaxResponseBytes` return the untouched origin body marked `private, no-store` behind OAC. Larger bodies or envelopes return `502 response-too-large` (`private, no-store`). Config errors, timeouts, and upstream failures return `private, no-store` errors documented in [`lambda-url-v2.contract.md`](lambda-url-v2.contract.md).

## Unverified live AWS checks

Everything above is verified offline against models built from AWS documentation and has not yet been tested on a live AWS account. Check these seven points on your first live deploy.

1. Confirm the exact `requestContext.authorizer.iam` fields Lambda populates for OAC-signed calls (the handler requires any one non-empty field among `accountId`, `userArn`, `callerId`, `callerIdentity`, `userId`, or `accessKey`).
2. Confirm whether Lambda strips `x-amz-date`, `x-amz-content-sha256`, and `x-amz-security-token` alongside `authorization` (the handler never relays them upstream either way).
3. Run the alternating `GET` smoke test to confirm `selectRequestOriginById` with a Lambda Function URL origin, OAC, and `Managed-AllViewerExceptHostHeader` delivers the expected `Host`, `Cache-Control`, and `Vary` headers.
4. Check `InvokedViaFunctionUrl: true` on the `lambda:InvokeFunction` permission, and remove that single line if your region or CloudFormation tooling rejects it (the permission stays scoped to your distribution `SourceArn`).
5. If enrolling `/` on a distribution using `DefaultRootObject`, run alternating `GET /` requests to confirm readers hit the Lambda and browsers hit the site origin.
6. Confirm your origin's bot rules allow `User-Agent: Marque-Origin-Fetch/1`.
7. If you turn on analytics, confirm that each event appears in CloudWatch Logs as its own bare JSON line with no prefix, and that the `filter-log-events` and Logs Insights queries above return it.
