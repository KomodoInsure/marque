# Marque on AWS: serverless adapter

This adapter serves Marque's optimized HTML to AI retrieval readers (`ChatGPT-User`, `Claude-User`, `Perplexity-User`) on a site behind Amazon CloudFront. Browsers, crawlers and training bots get the origin page unchanged. It applies the same rules as [`core/`](../../core) and [`examples/agent-edge`](../../examples/agent-edge):

- Only reviewed, exact public paths are enrolled.
- A user-agent is a format hint, not access control.
- Any doubt falls back to the original page.
- A rewritten page is never stored in a shared cache.

Marque is licensed `AGPL-3.0-only`. `dist/marque-lambda.zip` ships the repo root `LICENSE` at the top level, next to the unmodified JavaScript source (`handler.mjs`, `package.json`, `core/*.mjs`). The build fails if the root `LICENSE` is missing.

Nothing runs all the time. There is one `cloudfront-js-2.0` viewer-request function and one on-demand arm64 Lambda (`nodejs22.x` or `nodejs24.x`). The Lambda sits behind an `AWS_IAM` Function URL that only CloudFront Origin Access Control (OAC) can call. The stack has no ECS, EC2, API Gateway, VPC/NAT, WAF, provisioned concurrency or custom cache policies.

## Read first: what an enrolled path changes, and the `Host` constraint

Each enrolled page gets one **exact-path** CloudFront behavior, configured like this:

- all 7 methods,
- `Managed-CachingDisabled`,
- `Managed-AllViewerExceptHostHeader`,
- the Marque `viewer-request` function.

The function sends only eligible reader `GET`s to the Lambda. Everything else on that path reaches your site with its cookies, `Authorization`, query string, Next.js/RSC headers, CORS `OPTIONS` and `POST` intact, and nothing is shared-cached.

**`Host` on enrolled paths is the origin's own domain, never the viewer's.**

- Your site origin receives `Host: <SiteOriginDomain>`.
- The Lambda receives `Host: <function-url-domain>`.

CloudFront origin request policies apply per behavior, not per origin, and a Lambda Function URL rejects a foreign `Host`, so no single behavior can do both. A site that needs the viewer `Host` on an enrolled page is **not supported** by this topology, and there is no silent fallback. Do not enroll such a page. Paths that are not enrolled keep whatever your `DefaultCacheBehavior` does.

| File | Purpose |
| --- | --- |
| [`template.yaml`](template.yaml) | SAM/CloudFormation source template with clean placeholders. The build renders it. |
| [`parameters.example.json`](parameters.example.json) | Sample parameters for a standalone test stack. No secrets, no real hosts. |
| [`scripts/build.mjs`](scripts/build.mjs) | Local build and package. Uses Node 22+ and `/usr/bin/zip` only. |
| [`cloudfront-viewer-request.mjs`](cloudfront-viewer-request.mjs) | Generates the viewer-request code. The reader regex and bypass headers come from core. |
| [`handler.mjs`](handler.mjs) | Lambda Function URL (payload 2.0) handler. See [`lambda-url-v2.contract.md`](lambda-url-v2.contract.md). |
| `*.fixtures.mjs`, `*.test.mjs` | Contract suites and the package E2E suite ([`e2e-package.test.mjs`](e2e-package.test.mjs)) |

## Build, package and test locally (no AWS credentials)

```sh
cd adapters/aws
npm run build                                           # = npm run package: writes dist/
npm run build -- --public-paths '["/pricing","/docs/api"]'   # custom enrolled paths, one command
npm test                                                # needs no dist/: builds into its own temp dir
npm run verify                                          # build dist/, then test
```

The build renders `dist/template.yaml` from **one** list of public paths:

- the `PublicPaths` parameter (`Default` plus its single `AllowedValues` entry, so a mismatched deploy is rejected),
- one exact-path `CacheBehaviors` entry per path,
- `FunctionCode`.

You never edit `template.yaml` to change paths. Before it touches `dist/`, the build rejects:

- `*` (a wildcard),
- `\`, `//`, `?`, `#`, `%`, whitespace and control characters,
- dot segments and duplicates,
- paths over 255 characters (CloudFront's `PathPattern` limit).

`/` and `/docs/api` are fine. CloudFront allows 25 cache behaviors per distribution by default.

**Stack name: at most 42 characters.** `${AWS::StackName}-marque-viewer-request` (CloudFront Function name) and `${AWS::StackName}-marque-lambda-oac` (OAC name) must each fit CloudFront's 64-character limit.

| Artifact | What it is |
| --- | --- |
| `cloudfront-viewer-request.js` | Generated function code. The build fails above the 10,240-byte limit or outside the cloudfront-js-2.0 subset. |
| `lambda/` | The SAM `CodeUri`: `handler.mjs`; `LICENSE`; `package.json` (`AGPL-3.0-only`, `#marque/core` imports map); and only the runtime `core/*.mjs` reachable from `core/index.mjs`. |
| `marque-lambda.zip` | The same files at the zip root (`Handler: handler.handler`). Byte-for-byte reproducible: fixed mtimes, `zip -X`. It does not depend on the paths, which come from env config. |
| `template.yaml` | Self-contained and deployable. |

The E2E suite runs in its own temp directories outside the checkout, so a missing or stale `dist/` and concurrent runs never matter. It does the following:

1. Builds the package.
2. Unzips it into a fresh `os.tmpdir()` directory (or `/tmp`, if `TMPDIR` points into the repo).
3. Proves with a resolve hook that every loaded module stays inside that directory.
4. Reruns the Layer 2 contract suite against the extracted handler.
5. Drives viewer → generated function → CloudFront simulator → OAC/`AWS_IAM` → **extracted** Lambda → Kestrel origin (`integration/site/origin.mjs`). The simulator is configured from the rendered template's behaviors: `AllowedMethods`, `CachePolicyId` and `OriginRequestPolicyId`.

## Deploy option A: add Marque to an existing distribution (recommended)

Your distribution, domain, certificate and `DefaultCacheBehavior` stay as they are. With `ExistingDistributionId` set, the stack creates **no** distribution. It creates:

- the Lambda and its Function URL,
- the OAC,
- the CloudFront Function,
- both Lambda permissions, scoped to your distribution.

```sh
cd adapters/aws && npm run build -- --public-paths '["/pricing","/guides/migration"]'
sam deploy --template-file dist/template.yaml --stack-name marque \
  --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND --resolve-s3 \
  --parameter-overrides 'SiteOriginDomain=origin.example.com' 'ExistingDistributionId=E1234567890ABC'
```

Then, on your distribution, using the stack outputs:

1. **Add the origin.** Add origin `marque-reader-lambda` with:
   - domain = `ReaderFunctionUrlDomain`,
   - `https-only`, `TLSv1.2`,
   - origin access control = `LambdaOriginAccessControlId`.

   Keep the ID `marque-reader-lambda`. The function selects it by name.
2. **Add the behaviors.** For each enrolled path, add a behavior (copy the entries in `dist/template.yaml`):
   - `PathPattern` = the exact path,
   - target = your site origin,
   - `redirect-to-https`,
   - all 7 methods,
   - `Managed-CachingDisabled` (`4135ea2d-6df8-44a3-9df3-4b5a84be39ad`),
   - `Managed-AllViewerExceptHostHeader` (`b689b0a8-53d0-40ab-baf2-68738e2966ac`),
   - `CloudFrontFunctionArn` on `viewer-request`.

   Put these behaviors before any broader pattern that matches the same path.

   Enrolling `/` (the homepage) on a distribution that sets `DefaultRootObject` (for example `index.html`) needs a live check first. CloudFront's root-object mapping can rewrite `/` before the `/` behavior or the function's exact `/` match sees it.

`SiteOriginDomain` is the origin the Lambda fetches enrolled pages from. Use the same HTTPS origin your distribution already uses.

## Deploy option B: standalone test stack (no custom domain, certificate or DNS)

Leave `ExistingDistributionId` empty. The stack then creates its own distribution on `*.cloudfront.net` in front of your existing HTTPS origin, and production DNS is untouched.

`SiteHostHeader` defaults to `origin` (`Managed-AllViewerExceptHostHeader` on non-enrolled paths). CloudFront checks the origin's TLS certificate against a forwarded `Host`, and your origin has no certificate for `d123.cloudfront.net`. Use `viewer` (`Managed-AllViewer`) only when the distribution serves your real domain.

```sh
cd adapters/aws && npm run verify
cp parameters.example.json parameters.json   # set SiteOriginDomain to your HTTPS origin
# parameters.example.json deliberately omits PublicPaths, so the built template's pinned
# Default always applies, even after `npm run build -- --public-paths '[...]'`.

# AWS SAM
sam deploy --template-file dist/template.yaml --stack-name marque-test \
  --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND --resolve-s3 \
  --parameter-overrides 'SiteOriginDomain=origin.example.com'

# or plain CloudFormation: package dist/lambda/ to S3, then create the stack from the JSON file
aws cloudformation package --template-file dist/template.yaml \
  --s3-bucket '<artifact-bucket>' --output-template-file dist/packaged.yaml
aws cloudformation create-stack --stack-name marque-test --template-body file://dist/packaged.yaml \
  --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND --parameters file://parameters.json
```

`dist/marque-lambda.zip` is the same bundle for direct uploads: `aws lambda update-function-code --function-name '<name>' --zip-file fileb://dist/marque-lambda.zip`.

### Smoke test

Run this against the `DistributionDomainName` output, or your own domain for option A. Every optimization check uses a real `GET`: `-sD -` prints the headers and `-o /dev/null` drops the body.

```sh
D=$(aws cloudformation describe-stacks --stack-name marque-test \
  --query "Stacks[0].Outputs[?OutputKey=='DistributionDomainName'].OutputValue" --output text)
curl -sD - -o /dev/null "https://$D/pricing" -A 'Mozilla/5.0'       # browser: site page, origin Cache-Control
curl -sD - -o /dev/null "https://$D/pricing" -A 'Claude-User/1.0'   # reader: private, no-store; Vary: Accept-Encoding, User-Agent
curl -sD - -o /dev/null "https://$D/pricing" -A 'Mozilla/5.0'       # browser again: site page (never the reader HTML)
curl -sD - -o /dev/null "https://$D/pricing" -A 'Claude-User/1.0'   # reader again: private, no-store
curl -sD - -o /dev/null "https://$D/pricing" -A 'Claude-User/1.0' -H 'Cookie: session=x'          # credentials: unoptimized site page
curl -sD - -o /dev/null "https://$D/pricing" -A 'Claude-User/1.0' -H 'Authorization: Bearer x'    # credentials: unoptimized site page
curl -sI "https://$D/pricing" -A 'Claude-User/1.0'                  # HEAD check: HEAD bypasses to the unoptimized origin by design
curl -sD - -o /dev/null "https://$D/account" -A 'Claude-User/1.0'   # not enrolled: untouched site response
curl -s -o /dev/null -w '%{http_code}\n' "$(aws cloudformation describe-stacks --stack-name marque-test \
  --query "Stacks[0].Outputs[?OutputKey=='ReaderFunctionUrl'].OutputValue" --output text)pricing"   # 403: unsigned direct call
```

Do not use `curl -I` or `-X HEAD` for the reader check. `HEAD` is deliberately sent to the site origin, by both the viewer-request function and `core.shouldOptimize`, so it never shows the optimized response.

## Rollback

Every step is reversible. Readers fall back to the normal page as soon as routing is gone, and nothing Marque served was cached, so no invalidation is needed.

- **Option A, fastest:** remove the `viewer-request` function association from the Marque behaviors. Every request then goes to the site.
- **Option A, full:** delete the Marque exact-path behaviors. Those paths fall back to your `DefaultCacheBehavior` exactly as before. Then remove the `marque-reader-lambda` origin and `sam delete --stack-name marque`.
- **Option B:** `sam delete --stack-name marque-test` or `aws cloudformation delete-stack --stack-name marque-test`. Production DNS never pointed at it.
- **Bad Lambda release:** redeploy the previous zip or template. The function holds no state.

## How it works

```
viewer ─► CloudFront exact-path behavior (all methods, CachingDisabled, AllViewerExceptHostHeader)
           viewer-request function: always overwrites x-marque-variant = reader | origin
             reader (eligible GET only): cf.selectRequestOriginById("marque-reader-lambda")
             ├─► origin: site origin (Host: SiteOriginDomain), every cookie/header/query/method intact
             └─► reader: OAC SigV4 ─► AWS_IAM Function URL ─► Lambda (Host: Function URL domain)
                   Lambda re-checks eligibility, GETs the fixed site origin with
                   x-marque-origin-fetch: 1, runs core.optimize(), answers
                   Cache-Control: private, no-store; Vary: Accept-Encoding, User-Agent
viewer ─► DefaultCacheBehavior (*) ─► site origin   (no Marque function; your settings)
```

- **Why a regional Lambda:** rewriting the page needs the origin **body**. CloudFront Functions and Lambda@Edge response triggers cannot read it. A regional Lambda that fetches the approved origin itself can, and costs nothing while idle.
- **No shared cache on enrolled paths:** `Managed-CachingDisabled` means nothing is looked up or stored, so browser and reader responses cannot mix in either order. Every OAC Lambda response is also `Cache-Control: private, no-store`, including unoptimized fallbacks such as a core error or a malformed request. If you ever switch the enrolled behavior to a cache policy partitioned by `x-marque-variant`, the reader partition still stays empty. The suites prove both setups.
- **Reader eligibility:** a request gets `reader` only when **all** of these hold:
  - it is a `GET` on an exact, case-sensitive enrolled path,
  - it has an empty query (a bare `?` counts as empty in both layers),
  - the User-Agent matches core `isReader`,
  - it has no cookies, no `Authorization` or `Proxy-Authorization`, and none of core's `UNSAFE_REQUEST_HEADERS`. Those include preview and bypass headers and the 7 framework headers `rsc`, `next-router-state-tree`, `next-router-prefetch`, `next-router-segment-prefetch`, `next-action`, `x-nextjs-data` and `x-middleware-subrequest`. The list is read from core at build time, so rebuild after core changes it.
  - `Cache-Control` has no `no-transform` directive. A quoted value such as `ext="a, no-transform"` is not a directive. Malformed quoting (unclosed, quoted directive names, quotes inside tokens) fails closed to `origin` in both layers.
  - the `x-marque-origin-fetch` loop guard is absent.

  Everything else, including any exception, gets `origin`.
- **Credentials:** OAC (`always`) replaces the viewer's `Authorization` with its own SigV4 signature, so viewer credentials can only be detected **before** signing. The function therefore keeps every credentialed request on the site origin, where it arrives intact. With `AuthType: AWS_IAM`, the Lambda service validates the SigV4 signature and **removes `Authorization`** before invoking user code, and it fills in `requestContext.authorizer.iam`. `handler.mjs` accepts as service auth only an `authorizer.iam` identity with `Authorization` absent, or with `AWS4-HMAC-SHA256 …` from local proxies that pass it through. Any other `Authorization`, or any cookie, counts as a viewer credential. The Lambda's origin fetch is built from scratch:
  - it copies only `accept` and `accept-language`,
  - it sets a fixed `user-agent`, `accept-encoding: identity` and the loop guard,
  - it sends no cookies, no `Authorization` and no `x-amz-*` headers.
- **Fixed origin, no loops:** the Lambda fetches `MARQUE_ORIGIN_BASE_URL` + the enrolled path. It never uses `Host` or any viewer input to choose the target. It rejects loopback addresses, IP literals and its own Function URL host. The loop guard forces `origin` if the site ever routes back through the distribution.
- **Compressed origins:** `fetch()` decodes gzip, deflate, br and zstd. A rewritten or decoded body drops `Content-Encoding`. A pass-through body that is still raw compressed bytes keeps it and is returned base64-encoded, byte for byte.
- **Limits:** `MaxResponseBytes` is at most 4,500,000 (`handler.mjs` `MAX_RESPONSE_BYTES_LIMIT`), and the handler caps the serialized JSON response at 6,000,000 bytes (the buffered Function URL limit). Size and eligibility have two outcomes:
  - **Untouched origin response, marked `private, no-store` behind OAC:** the response is ineligible (not 200, not HTML, not `public`, has `Set-Cookie`, and so on), or its body is over core's `DEFAULT_MAX_BYTES` (1 MiB) but within `MaxResponseBytes`.
  - **`502 response-too-large` (`private, no-store`):** the body is over `MaxResponseBytes`, or the serialized response is over the 6,000,000-byte limit.

  Config errors, timeouts and upstream errors return `private, no-store` error pages. The details are in [`lambda-url-v2.contract.md`](lambda-url-v2.contract.md).

## Remaining live-only AWS assumptions

Everything above is verified locally against models built from AWS documentation. Nothing here has been verified on a live AWS account. These still need one check on a real deployment:

1. **The exact `requestContext.authorizer.iam` fields** Lambda populates for an OAC-signed call. The handler only requires one non-empty identity field (`accountId`, `userArn`, `callerId`, `callerIdentity`, `userId` or `accessKey`).
2. **Whether Lambda also strips `x-amz-date`, `x-amz-content-sha256` and `x-amz-security-token`** in addition to `authorization`. They are never relayed upstream either way.
3. **`selectRequestOriginById` with a Lambda Function URL origin plus OAC** on a behavior using `Managed-AllViewerExceptHostHeader`, and the resulting `Host` at each origin. Check this with the alternating `GET` smoke test above, reading `cache-control` and `vary`.
4. **`InvokedViaFunctionUrl: true`** on the `lambda:InvokeFunction` permission. This is a recent CloudFormation property. If your region or tooling rejects it, remove that one line: the permission stays scoped to the distribution's `SourceArn`.
5. **`/` with `DefaultRootObject`:** if you enroll the homepage on a distribution that sets `DefaultRootObject`, confirm with a live alternating `GET /` check that readers reach the Lambda and browsers get the site page.
6. **Origin bot rules:** the site origin must accept the Lambda's fixed `User-Agent: Marque-Origin-Fetch/1`.
