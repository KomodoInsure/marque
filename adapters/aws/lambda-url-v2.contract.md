# AWS Lambda Function URL handler contract (payload format 2.0)

| File | Role |
| --- | --- |
| [handler.mjs](handler.mjs) | Production Lambda handler exporting `handler` and `createHandler(deps)` |
| [consumer.mjs](consumer.mjs) | Optional second Lambda for [durable analytics](#durable-analytics), exporting `handler` and `createConsumerHandler(deps)` |
| [lambda-url-v2.fixtures.mjs](lambda-url-v2.fixtures.mjs) | Event, origin, and fetch fixtures plus response validators (no handler or core stand-ins) |
| [lambda-url-v2.contract.test.mjs](lambda-url-v2.contract.test.mjs) | Contract suite running `handler.mjs` against real `core/` |
| [scripts/preload.mjs](scripts/preload.mjs) | Offline generator of [preload](#preload) artifacts, exporting `generateAwsPreload(options)` |
| [cache-preload-timing.test.mjs](cache-preload-timing.test.mjs) | Suite for the [page cache](#page-cache), its preload and generator, and [stage timing](#stage-timing) |
| [package.json](package.json) | Zero dependencies, `#marque/core` subpath imports, and build/test scripts |

```sh
node --test adapters/aws/lambda-url-v2.contract.test.mjs                 # repository checkout
MARQUE_LAMBDA_URL_V2_SUBJECT=/tmp/zip/handler.mjs \
  node --test adapters/aws/lambda-url-v2.contract.test.mjs               # extracted Lambda zip
```

`handler.mjs` enforces the same rules as [`core/`](../../core/README.md) and never transforms a page that core would leave unchanged. Any unsupported or failed case returns either the original origin body or a `private, no-store` error response. Behind CloudFront OAC, no Lambda response is ever shared-cacheable (see [Private partition invariant](#private-partition-invariant)).

## Runtime and packaging

- `export async function handler(event, context)` is an async ESM entrypoint with no callback and no npm or native dependencies. `context` is optional and is read only by [durable analytics](#durable-analytics), for `getRemainingTimeInMillis()`. It runs on `nodejs22.x` and `nodejs24.x`. Configuration loads lazily from `process.env` on the first call and reloads only when those environment variables change, so importing the module never throws.
- `createHandler(deps)` validates configuration once. `deps` accepts `{ originBaseUrl, paths, timeoutMs?, maxResponseBytes?, requireServiceAuth?, functionUrlDomain?, siteOrigin?, markdown?, markdownByAccept?, actions?, fetchHtmlForActions?, metrics?, region?, observeAgents?, getAgentEvidence?, core?, fetch?, analytics?, actionIds?, writeLine?, durableAnalytics?, cache?, timingSampleRate?, onTiming?, timingJsonLog? }`, defaulting `actions` to none and `fetchHtmlForActions` to `false` (see [Site actions](#site-actions)), `core` to real core, `fetch` to `globalThis.fetch` (resolved per call), `actionIds` to none (see [Action exposures](#action-exposures)), and `analytics`, `durableAnalytics`, `cache`, and timing to off (see [Response analytics](#response-analytics), [Durable analytics](#durable-analytics), [Page cache](#page-cache), and [Stage timing](#stage-timing)).
- Module resolution tries `#marque/core`, `#marque/core/policy`, and `#marque/analytics` first via `package.json` `imports` (`./core/index.mjs`, `./core/policy.mjs`, and `./analytics/index.mjs`, because Node rejects `imports` targets that leave the package with `ERR_INVALID_PACKAGE_TARGET`). In the packaged zip (`handler.mjs`, `package.json`, `LICENSE`, `core/*.mjs`, `analytics/*.mjs`, `cache/index.mjs`, `cache/policy.mjs`, `cache/memory.mjs`, `cache/front.mjs`, `marque.actions.json` if built with `--actions`, and `marque.preload.json` if built with `--preload`, at the zip root, Lambda handler `handler.handler`), those map directly inside the bundle. In a repository checkout where `adapters/aws/core/` does not exist, a resolution error triggers a fallback to `../../core/index.mjs`, `../../core/policy.mjs`, and `../../analytics/index.mjs`. All three always load from the same copy, and non-resolution errors are rethrown. `#marque/analytics/queue` and `#marque/analytics/aws` resolve the same way, but load only when durable analytics has its first event.
- `#marque/cache` (`./cache/index.mjs`) loads only when a handler with a cache is created, from the copy that core came from. With the cache off, no file of `cache/` is loaded and a package may lack them. `createHandler()` loads it with `require()`, so that a bad cache option throws at once. Where `require()` of ES modules is not available (Node before 22.12, or `--no-experimental-require-module`), it is imported instead, and the first requests that may use the cache wait for it. `handler` always waits for it before it creates a handler. Other callers can `await loadCacheModule()` first. Without that, a bad option is found too late to throw: pages are then served without a cache, and one `console.error` line says why.
- Core APIs imported by `handler.mjs` are `shouldOptimize`, `optimize`, `isReader`, `DEFAULT_MAX_BYTES`, `UNSAFE_REQUEST_HEADERS`, and `prepareActions` (needed only for [actions](#site-actions)) from `core/index.mjs`, plus `CDN_CACHE_HEADERS`, `directives`, `parseDirectives`, `inspectResponseEligibility`, and `responseEligibility` (the fallback when a core has no `inspectResponseEligibility`) from `core/policy.mjs`. No core regex, header list, or directive parser is duplicated in `handler.mjs`.

### Environment variables

| Variable | Meaning |
| --- | --- |
| `MARQUE_ORIGIN_BASE_URL` | Required `https://host[/prefix]` |
| `MARQUE_PUBLIC_PATHS` | Required JSON array or comma-separated exact paths |
| `MARQUE_ORIGIN_TIMEOUT_MS` | Optional integer from 1 to 60000 (default 5000) |
| `MARQUE_MAX_RESPONSE_BYTES` | Optional integer from 1 to 4500000 (default 4194304, 4 MiB) |
| `MARQUE_REQUIRE_SERVICE_AUTH` | Optional `true` (default) or `false` (local development only) |
| `MARQUE_FUNCTION_URL_DOMAIN` | Optional extra self-loop guard |
| `MARQUE_MARKDOWN` | Exactly `true` passes `markdown: true` to core (default off). Needs `MARQUE_SITE_ORIGIN` |
| `MARQUE_MARKDOWN_BY_ACCEPT` | Exactly `true` also lets clients other than the named readers get Markdown (default off). Does nothing without `MARQUE_MARKDOWN`, and is then not an error. See [Agent routing](#agent-routing) |
| `MARQUE_ACTIONS_ENABLED` | Exactly `true` uses the bundled [`marque.actions.json`](#site-actions), if it exists (default off). Needs `MARQUE_SITE_ORIGIN` when that file has actions. With any other value the file is not opened |
| `MARQUE_FETCH_HTML_FOR_ACTIONS` | Exactly `true` asks the origin for HTML when a reader's `Accept` names Markdown and the page has an action (default off). Does nothing without actions, and is then not an error. See [Site actions](#site-actions) |
| `MARQUE_OBSERVE_AGENTS` | Exactly `true` also counts other agents in analytics (default off). Does nothing without analytics. See [Agent routing](#agent-routing) |
| `MARQUE_SITE_ORIGIN` | The site's public origin, such as `https://www.example.com`, for the source line and links in Markdown, and for the endpoints of [actions](#site-actions). Unset or empty means none. Any other invalid value is a configuration error, even with Markdown off |
| `MARQUE_METRICS` | Exactly `true` adds [serving metrics](#serving-metrics) to analytics events (default off) |
| `AWS_REGION` | Set by the Lambda runtime. The `region` in those metrics, or `null` when it is not a valid region code (`analytics/schema.mjs` `isValidRegion`: 2 to 32 lowercase letters, digits, or single inner hyphens, letter first) |
| `MARQUE_CACHE` | `true` or `memory` turns on the [page cache](#page-cache). Unset, empty, `false`, or `off` is off (default), and the next three variables are then not even checked. Any other value is a configuration error |
| `MARQUE_CACHE_PRELOAD` | Unset, empty, or `true` uses the bundled [`marque.preload.json`](#preload), if it exists. `false` or `off` does not open it. Any other value is a configuration error |
| `MARQUE_CACHE_MAX_TTL_MS` | Integer from 0 to 86400000, `cache.maxTtlMs` (default 300000). Anything else that is not empty is a configuration error |
| `MARQUE_CACHE_MAX_STALE_REVALIDATE_MS` | Integer from 0 to 2592000000, `cache.maxStaleRevalidateMs` (default 3600000, or 604800000 once a [preload](#preload) has given the instance a page). Anything else that is not empty is a configuration error |
| `MARQUE_TIMING_SAMPLE_RATE` | Decimal from 0 to 1, such as `0.05`, the share of requests that write a [timing](#stage-timing) line. Default 0, also for an invalid value |
| `MARQUE_ANALYTICS_JSON` | Exactly `true` writes one JSON line per analytics event to stdout (default off) |
| `MARQUE_ANALYTICS_ENABLED` | Exactly `false` turns those lines and durable analytics off again |
| `MARQUE_ANALYTICS_ENV` | `production` (default) or `test`. Any other value is recorded as `test` |
| `MARQUE_ANALYTICS_PAGE_ALIASES` | JSON object from enrolled path to page ID. Invalid JSON and invalid aliases are ignored |
| `MARQUE_ACTION_IDS` | JSON object from an action's endpoint path to its alias, such as `{"/api/availability":"check_stock"}`. Turns on [action exposures](#action-exposures), together with actions and analytics (default off). Invalid JSON and invalid entries are ignored |
| `MARQUE_ANALYTICS_DURABLE_MODE` | Exactly `sqs` or `sns` turns on [durable analytics](#durable-analytics). Anything else is off (default) |
| `MARQUE_ANALYTICS_SQS_QUEUE_URL` | Queue URL, needed for `sqs` |
| `MARQUE_ANALYTICS_SNS_TOPIC_ARN` | Topic ARN, needed for `sns` |
| `MARQUE_ANALYTICS_ENQUEUE_TIMEOUT_MS` | Integer from 50 to 5000 (default 1000, also for an invalid value) |
| `MARQUE_ANALYTICS_AWS_REGION` | Optional. Default: the Lambda's own region |
| `MARQUE_ANALYTICS_AWS_ENDPOINT` | Optional `https://` endpoint for SQS or SNS, without credentials, query, or fragment |
| `MARQUE_ANALYTICS_ALLOW_LOOPBACK_HTTP` | Exactly `true` also allows `http://` to loopback in the queue URL and endpoint. For local tests only |

Missing or invalid configuration returns `500 config-invalid`, logs one `console.error` message line, and performs zero fetches. Analytics and timing variables never cause that error.

## Event mapping (payload format 2.0 input)

| Event field | Handling |
| --- | --- |
| `version`, `rawPath`, `requestContext.http.method` | `version` must equal `"2.0"` and `rawPath` must start with `/`, otherwise returns `400 invalid-event` |
| `rawPath` | Exact case-sensitive match against `paths`, never normalized or percent-decoded |
| `rawQueryString` | Non-empty values pass through with the query preserved on the origin URL. A bare `?` arrives as `""` with no trailing `?` |
| `headers` | Lowercased, with only the [outbound allowlist](#outbound-origin-request-headers) forwarded upstream, plus conditional headers on a pass-through |
| `cookies[]` | Any entry marks viewer credentials and merges into `cookie` on the core `Request` |
| `requestContext.authorizer.iam` | Evidence of AWS IAM service auth |
| `requestContext.domainName` | Used only for self-loop detection, never as the origin |
| `body`, `isBase64Encoded` | Ignored because only `GET` and `HEAD` are accepted and origin fetches carry no body |

## Response mapping (payload format 2.0 output)

Every response matches `{ statusCode, headers, cookies?, body, isBase64Encoded }` with no extra keys, validated by `assertValidLambdaUrlV2Response`.

- `headers` keys are lowercase tokens and values contain no CR or LF. `set-cookie` is excluded from `headers` and emitted as individual entries in top-level `cookies[]` via `Headers#getSetCookie()`.
- `content-length` and hop-by-hop headers are dropped, and outbound requests always send `accept-encoding: identity`.
- Because `fetch()` decompresses `gzip`, `deflate`, `br`, and `zstd` while retaining the `content-encoding` header, `isRawEncodedBody(contentEncoding, bytes)` checks magic bytes for the outermost coding (gzip `1f 8b`, zstd `28 b5 2f fd`, zlib header for deflate) and treats unknown codings as raw. Rewritten or decoded bodies drop `content-encoding`, while raw undecoded pass-through bodies preserve `content-encoding` and return base64 (`isBase64Encoded: true`).
- Rewrites and valid UTF-8 text pass-throughs return plain strings (`isBase64Encoded: false`). Binary or non-UTF-8 payloads return base64 (`isBase64Encoded: true`). `HEAD` responses return an empty body.

## Service auth and viewer credentials

For `AWS_IAM` Function URLs, Lambda validates the SigV4 request, strips the `Authorization` header before invoking user code, and populates `requestContext.authorizer.iam`.

`serviceAuth` is `true` when `authorizer.iam` is an object containing a non-empty string in `accountId`, `userArn`, `callerId`, `callerIdentity`, `userId`, or `accessKey`, and `authorization` is either absent (real AWS behavior) or begins with exact `"AWS4-HMAC-SHA256 "` (local proxy passthrough).

| Event | Mode / `serviceAuth` | Outcome (`requireServiceAuth: true`, default) |
| --- | --- | --- |
| `iam`, no `authorization` (real `AWS_IAM`) | `oac-service` / `true` | Eligible for optimization, `x-amz-*` stripped before core |
| `iam` plus `AWS4-HMAC-SHA256 ...` (proxy) | `oac-service` / `true` | Eligible for optimization, `authorization` and `x-amz-*` stripped before core |
| No `iam` plus any `authorization` (including spoofed SigV4) | `viewer-credentials` / `false` | `403 service-auth-required`, zero fetch |
| `iam` plus `Bearer`/`Basic`/`Digest`, lowercase `aws4-hmac-sha256`, or empty `authorization` | `viewer-credentials` / `false` | `403`, zero fetch |
| `x-amz-security-token` without `iam` | `viewer-credentials` / `false` | `403`, zero fetch |
| No `iam` (or empty `iam: {}`), no credentials | `anonymous` / `false` | `403`, zero fetch |
| Service auth plus `cookies[]`, `cookie`, `proxy-authorization`, `poppy-session`, or `x-marque-viewer-credentials` | `viewer-credentials` / `true` | Pass-through without optimization, zero credentials forwarded |

With `requireServiceAuth: false` (local development only), each `viewer-credentials` case passes through unoptimized while still forwarding zero credentials.

## Fixed origin, mixed content, and loop guard

`validateLambdaUrlConfig` runs at startup and throws `TypeError` on invalid inputs.

- `originBaseUrl` must use `https://` (`http://` is rejected as mixed content), with no userinfo, query, or fragment. An optional path prefix is permitted.
- The origin host cannot be `localhost`, an IP literal, `*.lambda-url.<region>.on.aws`, or `functionUrlDomain`.
- `siteOrigin` is `null` or an exact public `https://host[:port]` origin, with an optional final slash and no userinfo, path, query, fragment, or surrounding space. Its host cannot be any host refused above or an `.invalid` name. It is required when `markdown` is `true` and when there are `actions`, with no fallback to `originBaseUrl`, `Host`, `X-Forwarded-Host`, or `requestContext.domainName`. It may equal the origin of `originBaseUrl` when you set it so.
- Each path in `paths` must begin with `/`, stay within `MAX_PUBLIC_PATH_LENGTH = 255` characters (CloudFront's `PathPattern` limit), and contain no `//`, `.` or `..` segments, `*`, `?`, `#`, `%`, `\`, whitespace, or control characters. `/` and `/docs/api` are valid.
- `actions` is what core's `prepareActions(actions, { paths })` accepts, see [Site actions](#site-actions).

Per-request checks run in this order, with zero upstream fetches on the first five.

1. Incoming `x-marque-origin-fetch` returns `508 loop-detected`.
2. Matching `requestContext.domainName` against the origin host returns `500 origin-misconfigured`.
3. Methods outside `GET` and `HEAD` return `405` with `allow: GET, HEAD`.
4. Unenrolled `rawPath` returns `404 path-not-enrolled`.
5. Missing service auth returns `403 service-auth-required` when `requireServiceAuth` is enabled.
6. The origin URL is constructed as `origin + pathPrefix + rawPath [+ "?" + rawQueryString]` and verified against the configured origin. Core's `Request` uses `siteOrigin + rawPath`, or `origin + rawPath` without a `siteOrigin` (never with `pathPrefix`), so exact path checks match public paths and Markdown only ever names the public origin.
7. `fetch(url, { method, headers, redirect: "manual", signal })` runs under a ref'd `AbortController` timer bounding the fetch, `core.optimize`, and body read, returning `504` on timeout.
8. 3xx responses are returned unfollowed with `location` intact and never optimized.

### Outbound origin request headers

| Header | Rule |
| --- | --- |
| `accept`, `accept-language` | Copied from the viewer (the only viewer headers sent when the page may be optimized). The one exception is `accept`, which `fetchHtmlForActions` replaces with `text/html` under the conditions in [Site actions](#site-actions) |
| `if-match`, `if-none-match`, `if-modified-since`, `if-unmodified-since` | Copied from the viewer only on a pass-through, see [Conditional requests](#conditional-requests). Never sent when the page may be optimized |
| `user-agent` | Fixed `Marque-Origin-Fetch/1` (`core.isReader` is `false`, preventing loops through CloudFront) |
| `accept-encoding` | Fixed `identity` |
| `x-marque-origin-fetch` | Fixed `1` |
| Everything else | Omitted, including all viewer credentials, all `x-amz-*` headers (including `x-amz-cf-id`), all `UNSAFE_REQUEST_HEADERS`, `x-marque-variant`, `host`, `x-forwarded-*`, `forwarded`, `via`, and `cache-control` |

Contract tests verify against both a recording fetch and Kestrel's `fetchOrigin` that neither IAM service auth headers nor viewer credentials, `if-range`, or `x-amz-cf-id` ever reach the origin.

### Conditional requests

A rewrite carries no `ETag` or `Last-Modified`, so only the origin can evaluate a validator. `CONDITIONAL_REQUEST_HEADERS` lists `if-match`, `if-none-match`, `if-modified-since`, and `if-unmodified-since`. Any of them, whatever its value, keeps a request from being optimized in both layers:

- **Layer 1.** The viewer-request function sets `x-marque-variant: origin` and makes no `cf.*` call, so the site origin gets the request directly and the Lambda is not invoked.
- **Layer 2.** If one reaches the Lambda anyway, `core.optimize` is not called. The four headers go out on the origin request and the origin's `304`, `412`, or `200` comes back unoptimized, with `private, no-store` in the [private partition](#private-partition-invariant).

Layer 2 passes validators on for every ineligible request, such as a non-reader or `HEAD`, not only for readers. Node's `fetch()` adds `Cache-Control: no-cache` and `Pragma: no-cache` to a request with validators, and some origins then answer `200` with the full page instead of `304`. Layer 1 has no such effect.

In [response analytics](#response-analytics), a `304` or `200` is `original/request_bypass` and a `412` is `error/upstream_4xx`. A request that Layer 1 sent to the site emits nothing.

## Optimization rules

A request is optimized only when every condition below holds, otherwise the origin body returns unchanged under the private partition invariant.

- **Adapter request checks.** Method is `GET`, `rawQueryString` is empty, no viewer credentials exist, none of `NON_CREDENTIAL_BYPASS_HEADERS` (derived directly from core's `UNSAFE_REQUEST_HEADERS`, including the 7 Next.js/RSC framework headers, minus credentials) or `CONDITIONAL_REQUEST_HEADERS` is present, `hasUnsafeRequestCacheControl(cache-control)` is `false` (strict RFC 9111 §5.2 `parseDirectives`, rejecting `no-transform` and any malformed value), and `core.isReader(ua)` is `true` (with an effective `markdownByAccept`, core decides instead, see [Agent routing](#agent-routing)). When `x-marque-variant` is present it must equal `reader`, so `observe` is never optimized, and when `requireServiceAuth` is `true` (all OAC deployments) `x-marque-variant: reader` is required so the Lambda trusts only requests vetted by the CloudFront viewer-request function before OAC stripped viewer headers.
- **Core request checks.** `core.shouldOptimize(coreRequest, paths)` returns `true`.
- **Origin response checks.** `isOptimizableOriginResponse(response, optimizeMaxBytes)` checks core's `inspectResponseEligibility` plus strict malformed-directive rejection across `Cache-Control` and all `CDN_CACHE_HEADERS`, refusing `private`, `no-store`, `no-transform`, `Set-Cookie`, `Signature`, and `Signature-Input`.
- **Byte cap and clone safety.** `optimizeMaxBytes = min(core.DEFAULT_MAX_BYTES, maxResponseBytes)`. The handler retains a clone of the original response while invoking `core.optimize(coreRequest, response, paths, { maxBytes: optimizeMaxBytes })`, returning the original clone on decline, exception, or timeout.
- **Markdown.** With `markdown: true`, that options object also gets `markdown: true`. Core alone reads `Accept` and picks `text/markdown; charset=utf-8` or compact HTML. Markdown is returned as UTF-8 text, never base64, under the same rules as any other rewrite. The options are unchanged while it is off.
- **Actions.** With `actions`, that options object also gets `actions` and `url`, see [Site actions](#site-actions). Without any, neither key is present.
- **Timing.** With `metrics: true` and a counted request, the options also get `onProcessingStart`, see [Serving metrics](#serving-metrics). A request in the [timing](#stage-timing) sample gets that and `onTimings`.
- **Rewrite detection.** `isRewrittenResponse(result)` requires status `200`, `cache-control` containing `private` and `no-store` without `public` or `s-maxage`, and `vary` containing `User-Agent` or `*`. On a rewrite, the handler keeps core's `cache-control` and `vary` and deletes `CDN_CACHE_HEADERS`, `expires`, `age`, `pragma`, and `set-cookie` as defense in depth. It also deletes the origin's own headers under the reserved names `x-marque`, `x-marque-*`, `x-lab`, and `x-lab-*`, so that a page looks the same whether it was just made or comes from the [page cache](#page-cache). Unrewritten responses keep them. Outside the private partition, unrewritten responses keep their original `cache-control`.

### Site actions

`actions` lists the read-only `GET` actions that the site's operator declares for enrolled pages. The [README](README.md#opt-in-site-actions) shows the format and the setup.

- **Validated once.** `validateLambdaUrlConfig` calls `core.prepareActions(actions, { paths })` and keeps the frozen result. `undefined`, `[]`, and a prepared list without entries become `null`, which is off. `null` and anything else invalid throw a `TypeError`, and so does an action whose `path` is not in `paths` or whose `endpoint` is. A list that is already prepared is accepted.
- **`siteOrigin` is required** with any action, also when `markdown` is `false`. A custom `core` without `prepareActions` is refused with one, and works as before without.
- **Per request.** `core.optimize()` gets `actions`, the prepared list, and `url`, which is `siteOrigin + rawPath`. The URL never comes from `originBaseUrl`, `Host`, `X-Forwarded-Host`, or `requestContext.domainName`. Core picks the actions of that path.
- **Core decides whether an action fits.** The page must stay smaller than the original with it. If it does not, the response is the one that the reader would get without `actions`. Markdown without the action never replaces compact HTML that has it.
- **`fetchHtmlForActions`** is for origins that answer an `Accept` naming Markdown with Markdown of their own, which core cannot add an action to. It is a boolean, `false` by default, and stays `false` in the validated configuration without actions. With it, the outbound `accept` becomes `text/html` only when all of these hold: the request is eligible, an action has exactly this `rawPath`, the viewer's `Accept` contains `text/markdown` in any case, and none of `CONDITIONAL_REQUEST_HEADERS` or `SIGNED_REQUEST_HEADERS` (`signature`, `signature-input`, `signature-agent`) is present. Core still gets the viewer's own `Accept` and picks the format from it. When the HTML cannot be rewritten, the reader gets that HTML, not the origin's Markdown.
- **Nothing else changes.** Eligibility, the [private partition](#private-partition-invariant), the size limits, the rest of the fetch to the origin, and the `marque.response.v1` and `marque.agent_observation.v1` events are the same. [Action exposures](#action-exposures) are a separate opt-in. The handler never calls an endpoint. The viewer-request function does not know about actions, and an endpoint is not enrolled, so a call to it goes to the site.

Where the list comes from:

| Entry point | Source |
| --- | --- |
| `handler` | `configFromEnv()`: the file `marque.actions.json` next to `handler.mjs`, only when `MARQUE_ACTIONS_ENABLED` is exactly `true`. Otherwise none |
| `createHandler({ actions })` | That option alone. Neither the file nor the variable is read |
| `createHandler({ ...configFromEnv(), actions })` | That option, which replaces the file's list. With `MARQUE_ACTIONS_ENABLED=true`, `configFromEnv()` still reads the file and throws if it is damaged. The variable does not turn off a list passed like this |

No environment variable holds the list: Lambda allows 4 KB for all of them together. `npm run build -- --actions <file>` refuses a file that is not valid UTF-8, validates the list with the same core, and writes it as canonical JSON to `lambda/` and `marque-lambda.zip`. Without that option there is no file, which means no actions, also with `MARQUE_ACTIONS_ENABLED=true`. With the variable on, a bundled file that cannot be read, is not valid UTF-8 or JSON, or is invalid is a `500 config-invalid`, and so is one with actions but no `MARQUE_SITE_ORIGIN`. The log line for it never quotes the file.

### Agent routing

`observeAgents` and `markdownByAccept` are independent and default to `false`. Behind CloudFront each needs a viewer-request function built with the same option, so [`scripts/build.mjs`](scripts/build.mjs) (`--observe-agents`, `--markdown-by-accept`) pins both as template parameters. The [README](README.md#opt-in-agent-routing) lists what the function matches.

| `x-marque-variant` | Set by Layer 1 when | In the Lambda |
| --- | --- | --- |
| `reader` | A named reader, or with `markdownByAccept` a client that prefers Markdown | May be optimized |
| `observe` | `observeAgents` only, and [with a cost](README.md#what---observe-agents-costs): a core agent `User-Agent`, any `Signature-Agent`, or a preference for Markdown | Never optimized. The origin's page, as a pass-through |
| `origin` | Everything else | Not invoked |

- **Inherent restriction.** Layer 1 sends only safe anonymous `GET` requests to the Lambda, whatever the options. Agent requests that are signed in, carry a cookie, a query string, a conditional header, or any of core's `UNSAFE_REQUEST_HEADERS`, or are not `GET`, always go to the site origin, so they cannot be observed or answered here. OAC overwrites `Authorization`, and the handler's own origin fetch is anonymous.
- **`markdownByAccept`.** Effective only with `markdown: true`. The handler then calls `core.shouldOptimize(request, paths, { markdown: true, markdownByAccept: true, ...evidence })` and adds the same options to `core.optimize()`, without its own `isReader` check. Core decides. A core that does not know the option serves named readers only.
- **`observeAgents`.** Off by default, so that no crawler or interactive agent is served through the Lambda. With it on, an observed page over `maxResponseBytes` or the envelope limit returns `502 response-too-large`, an origin slower than `timeoutMs` returns `504 upstream-timeout`, a `200` carries `private, no-store` without CDN cache headers, and the origin sees `Marque-Origin-Fetch/1`. CloudFront or AWS WAF logs observe agents without these effects. The option is passed to the analytics collector. While it is `false`, only named readers are counted, even when another client got Markdown.
- **Reason of an unoptimized request.** When core has `inspectRequestDelivery()`, an observed agent's event carries its reason, such as `crawler_not_eligible`, also when the handler stopped the request first, or `request_bypass` when core would have allowed it. Without `markdownByAccept`, core says only `not_reader`, which is recorded as `not_optimized`. A named reader's event keeps its existing reasons, and any newer one, such as `ambiguous_agent`, becomes `request_bypass`.
- **Both off.** Without `getAgentEvidence`, core is called with the same arguments as before these options existed.
- **Unreadable headers.** When a viewer header has a value that `Headers` refuses, such as one outside Latin-1 in `Signature-Agent`, core cannot see it. The request then gets the original page, whoever sent it.
- **Custom origin request policy.** One must forward every header in `LAMBDA_ORIGIN_REQUEST_HEADERS` ([`cloudfront-viewer-request.mjs`](cloudfront-viewer-request.mjs)), or core decides without the signature and `Sec-Fetch-*` headers. Those ten are CloudFront's default quota.

#### Agent evidence

Nothing in the default stack verifies who the viewer is. There is no WAF or bot check, `authorizer.iam` is CloudFront's own identity, and any viewer can send any header. The handler therefore never reports a verified agent by itself.

`getAgentEvidence(request)` is for a custom handler that has a trusted source. It receives core's `Request` and returns, synchronously, any of `host`, `verifiedSignature`, `verifySignature`, `clientIp`, and `ipRanges`, as `classifyAgent()` in [`core/agents.mjs`](../../core/agents.mjs) takes them. For a host's own bot check that is `{ host: { verified: true, family: "GPTBot" } }`: a bare `verified: true` identifies nobody.

- It applies to serving whatever `markdownByAccept` and `observeAgents` say, and can only turn a request down. A request that claims `Claude-User` gets the original page when the evidence names `GPTBot`. It never makes a client a reader.
- It is asked at most once per request, so core and analytics see one answer. Other keys are dropped. `verifySignature` also runs at most once per request, so it can refuse replays. One that throws or returns a promise gives no evidence.
- `analytics.getAgentEvidence` is separate: it informs events and never a response. With both, the handler's own is used.
- If it throws or returns a promise, that request is served as if `markdownByAccept` were off, and analytics gets no evidence. The response never fails because of it.
- Never derive a family from a request header, unless your own edge code overwrites that header on every request.

### Page cache

`cache` is off by default: `undefined`, `null`, `false`, and `{ enabled: false }` load, read, and hash nothing. `true`, or a plain object of options, gives the handler up to three caches from [`createCompactHtmlCache()`](../../cache/README.md).

| Cache | Namespace | Used for |
| --- | --- | --- |
| HTML | `<namespace>:html` | Named readers that do not prefer Markdown |
| Markdown | `<namespace>:markdown` | Named readers that prefer it, with `markdown` |
| Markdown by Accept | `<namespace>:markdown-by-accept` | Other clients that core allows Markdown only, with an effective `markdownByAccept` |

- **Every request rule comes first.** A cache is asked only for a request that is eligible under all the rules above. Every other request goes to the origin and is `bypass`. So does a signed request for a page where `fetchHtmlForActions` applies, because the origin is then asked for something else than for an unsigned one.
- **The key is what the origin is sent.** `Accept` and `Accept-Language` are taken from the outbound request, and `Cache-Control` and `Pragma` from the viewer's. With `fetchHtmlForActions`, every unsigned request that names `text/markdown` for a page with an action is sent `Accept: text/html`, so all of them share one copy in their cache, whatever else their `Accept` says. No other viewer header can change or select a page.
- **What a page was made with is part of its version:** SHA-256 over the runtime files of `core/`, `cache/index.mjs`, `cache/policy.mjs`, and `handler.mjs`, the origins and path prefix, `markdown`, `markdownByAccept`, `fetchHtmlForActions`, the byte cap, the actions, and `cache.version`. Change `cache.version` yourself when a shared `store` outlives a change to a custom `core`.
- **Options.** `namespace` is 1 to 44 and `version` 1 to 64 letters, digits, `.`, `_`, `:`, or `-`. `maxTtlMs` is at most 86400000 and `maxStaleRevalidateMs` at most 2592000000. `preload` and `onPreloadStatus` are described [below](#preload). `representation`, `markdown`, `allowedOrigins`, and `requestIdentityEncoding` are set by the handler and refused. All others, such as `maxEntries`, `maxBytes`, `store`, and `frontCache`, go to the cache as they are, and it checks them itself. The size limits apply to each of the three caches.
- **Revalidation.** The conditional request has `If-None-Match` and `Cache-Control: max-age=0`. A `304` that the cache cannot use is followed by one full fetch in the same request. An origin error is answered as one: an old page never hides it.
- **A `304` that nobody asked for** is `502 upstream-error`, with the usual headers of an [error](#error-responses), and analytics counts `error/upstream_error`. Without a cache, or for a request that bypasses it, the origin's `304` is passed on as before.
- **One timeout.** `timeoutMs` covers the store, waiting for another request's fetch, and the preload, as well as the fetch and core. When it runs out, the answer is `504 upstream-timeout`.
- **Same response, same events.** A cached page has the headers of a rewrite, always with `private, no-store`, and gives the same `marque.response.v1` and `marque.action.v1` events as when it was made. `processingUs` is `null` when core did not run for the request.

### Preload

`cache.preload` is a parsed `marque.aws.preload.v1` artifact. `handler` reads it from `marque.preload.json` next to `handler.mjs`, at most 4 MiB and never more than one byte past that, and only with the cache on.

- **Only for the handler's own memory.** `preload` together with any `store` or with `frontCache` throws a `TypeError` before either is touched. A refused preload could otherwise not be taken back without removing pages that are not its own.
- **All or nothing.** The digests, the settings, the paths, and the namespace and kind of every page are checked before the caches are opened. The settings must be the very same fields, also those that are `null`. If anything does not match, none of the pages is used. The same goes when the cache itself then refuses a page. After a refusal, or when every page is too old, the cache works exactly as without a preload, with its ordinary limits.
- **Never an error.** A refusal does not fail a request and is never `config-invalid`. `onPreloadStatus(status)` gets `{ status: "loaded" | "expired", imported, skipped }` or `{ status: "rejected", reason }`, with a fixed code as the reason. One line on stderr repeats it, only with `timingJsonLog: true` and a sample rate above 0: `{"source":"marque-aws-reader","level":"warn","code":"preload_rejected","reason":"binding_mismatch"}`.
- **Revalidation only.** A preloaded page is never fresh. Its first use needs a `304` with a matching `ETag`, and a `304` with another `Link` or `X-Robots-Tag` than a Markdown page was made with is not enough. It can be used until `maxStaleRevalidateMs` after `capturedAt`, 7 days by default, by the shorter of the generator's limit and the handler's.

`generateAwsPreload(options)`, or `npm run preload`, makes the artifact from the origin's pages. It never uses the network by itself. The pages come from `snapshots`, or from an explicit `fetch` with `capturedAt`, and the only clock is `capturedAt`, so the same input gives the same bytes. A `marque.aws.preload-snapshots.v1` object is:

| Field | Value |
| --- | --- |
| `schema` | `marque.aws.preload-snapshots.v1` |
| `capturedAt` | UTC time, such as `2026-12-20T12:00:00Z`. A date that does not exist is refused |
| `entries[].path` | A public path |
| `entries[].accept`, `entries[].acceptLanguage` | The request headers it was captured with. `null` or `""` is none. Left out, the page is used for any value, which is an error if its `Vary` names the header |
| `entries[].status` | `200`, also the default |
| `entries[].headers` | The response headers, each a string or an array of strings. Headers about the transfer, such as `content-encoding`, are ignored |
| `entries[].body` or `entries[].bodyBase64` | The uncompressed page, as text or as base64 |

Each page then goes through the real handler twice, first as it is fetched and then from the finished artifact with a `304` that repeats no `Link`, `X-Robots-Tag`, or `Content-Type`. The generator throws if any requested page would not be served from it, for example without an `ETag`.

`npm run build -- --preload <file>` checks the artifact before it touches the output directory, and refuses one with other code, actions, paths, or `--markdown-by-accept` than the build, or with a `cache.namespace` or `cache.version`, which the built Lambda does not have. The origins and the other settings are stack parameters, so only the Lambda can compare them.

### Private partition invariant

When `requireServiceAuth` is `true` (every OAC deployment) or the request carries `x-marque-variant: reader` or `observe`, every response leaving the handler carries `cache-control: private, no-store` with all `CDN_CACHE_HEADERS`, `expires`, `age`, and `pragma` removed. That applies to rewrites, unoptimized fallbacks (core decline or error, ineligible origin responses, HTML over 1 MiB, malformed or `no-transform` request `Cache-Control`, non-reader user-agents, bypass headers, viewer credentials), unfollowed 3xx redirects (preserving `location`), and raw encoded pass-through bodies.

This guarantees that an unoptimized fallback or transient failure never stores public origin HTML under the `reader` or `observe` cache partition. Only local standalone mode (`requireServiceAuth: false` with neither variant) forwards origin `Cache-Control` and CDN headers untouched.

### Directive parser parity

`handler.mjs` re-exports `parseDirectives` directly from `core/policy.mjs` and refuses to load if core omits it. `hasMalformedQuotes(value)` returns `parseDirectives(value).malformed` (kept for compatibility), `hasUnsafeRequestCacheControl(value)` returns `malformed || names.has("no-transform")`, and `isOptimizableOriginResponse` fails closed on malformed `Cache-Control` or `CDN_CACHE_HEADERS`.

Optional whitespace around `=` (`ext= "a"`) and quoted commas (`ext="a, no-transform", max-age=0`) are valid. Rejected shapes include empty values (`ext=`), non-token directive names (`public, "private"`), stray quotes inside tokens (`ext=a"b`, `a"=b`), trailing characters after a closing quote (`ext="x"y`, `public, ext="unclosed, private, other="unclosed`), unclosed quotes (`ext="unclosed`), and dangling escapes (`ext="a\`). Contract tests verify exact parity between `handler.mjs` and core across valid, malformed, and even-quote-count inputs, plus defense-in-depth handler checks when a mock core skips validation.

## Response size limits

Buffered Function URLs cap the serialized JSON response envelope at 6,291,456 bytes, counting JSON escaping and base64 overhead alongside raw body bytes.

- `toLambdaResponse` measures `Buffer.byteLength(JSON.stringify(response))` and returns `502 response-too-large` (`private, no-store`) above `LAMBDA_URL_MAX_ENVELOPE_BYTES = 6_000_000`. This catches both base64 expansion (4/3 growth on binary bodies) and JSON string escaping (`"` doubling to `\"`).
- `maxResponseBytes` defaults to 4 MiB and caps at `MAX_RESPONSE_BYTES_LIMIT = 4_500_000`.
- A declared `Content-Length` above `maxResponseBytes` cancels the body and returns `502 response-too-large`, and chunked streams overflowing `maxResponseBytes` abort mid-stream with the same error.
- When `maxResponseBytes` is set below 1 MiB, core receives that tighter cap. HTML between core's 1 MiB cap and `maxResponseBytes` passes through unoptimized.

## Kestrel sample site coverage

Contract tests run against both the offline fixture mirror and real `integration/site/origin.mjs` (`fetchOrigin`) when present, using real core.

| Route | Origin response | Enrolled | Outcome |
| --- | --- | --- | --- |
| `/pricing`, `/guides/migration` | `200`, public HTML with `cdn-`/`vercel-cdn-`/`surrogate-control`, `etag`, `last-modified`, `accept-ranges`, `content-length` | Yes | Rewritten by core with stale headers stripped, `cache-control: private, no-store`, and `vary: Accept-Encoding, User-Agent` |
| `/pricing-estimator` | Public HTML with CSS-hidden prices | No | `404`, zero fetch |
| `/app` | Public JS shell HTML | No | `404`, zero fetch |
| `/account` | Private HTML with `Set-Cookie: kestrel_session=...` | No | `404`, zero fetch (if mistakenly enrolled, passes through with `cookies[]` and `private, no-store` without calling core) |
| `/old-pricing` | `301` to `/pricing` | No | `404`, zero fetch (if mistakenly enrolled, returns `301` unfollowed with `location` intact and `private, no-store` in the private partition) |

Because `/app` and `/pricing-estimator` pass HTTP response eligibility gates, exact path enrollment is what excludes them.

## Error responses

Every error returns `content-type: text/plain; charset=utf-8`, `cache-control: private, no-store`, `x-content-type-options: nosniff`, `x-marque-fail-safe: <reason>`, and generic status text with no internal details.

| Reason | Status |
| --- | --- |
| `invalid-event` | 400 |
| `service-auth-required` | 403 |
| `path-not-enrolled` | 404 |
| `method-not-allowed` | 405 |
| `origin-misconfigured` | 500 |
| `config-invalid` | 500 |
| `upstream-error` (network failure, broken stream, or with a [page cache](#page-cache) a `304` that was not asked for) | 502 |
| `response-too-large` | 502 |
| `upstream-timeout` | 504 |
| `loop-detected` | 508 |

## Response analytics

With `analytics` or `MARQUE_ANALYTICS_JSON` set, the handler emits at most one `marque.response.v1` event per request, defined by [`analytics/schema.mjs`](../../analytics/schema.mjs). It is recorded once, after the final envelope exists, so a rewrite that then exceeds the envelope cap or times out counts as an error. Core's `onDecision` only supplies the reason and byte counts, because core can still report `optimized` after the handler has answered 504.

| Served | Event |
| --- | --- |
| Rewrite | `compact/optimized` |
| Original, origin response not eligible | `original/<core response reason>` |
| Original, core declined | `original/<core decision reason>` |
| Original, core threw | `original/runtime_error` |
| Original, request not eligible | `original/<core request reason>`, or `original/request_bypass` for an adapter-only check |
| Origin `4xx` or `5xx` | `error/upstream_4xx` or `error/upstream_5xx` |
| `502 upstream-error` | `error/upstream_error` |
| `504 upstream-timeout` | `error/upstream_timeout` |
| `502 response-too-large` | `error/too_large` |

- Requests rejected before the origin step (`400`, `403`, `404 path-not-enrolled`, `405`, `500`, `508`), `HEAD`, user agents other than the named readers (unless [`observeAgents`](#agent-routing) is on), and internal subrequests emit nothing.
- The outcome comes from the handler's own control flow, never from `x-marque-fail-safe`, which an origin could send.
- `analytics` is a function that receives each event, or `createAnalyticsCollector()` options. `paths` and `adapter` are always set by the handler. When environment variables are used too, their labels win, and one writer never gets the same event twice.
- JSON lines go through `writeLine(line)`, which defaults to `process.stdout.write(line + "\n")`. `jsonLog: true` also uses `writeLine`, never `console.log`, because Lambda prefixes console output with the request ID.
- The stdout write is fire and forget: never awaited, and not guaranteed to finish before Lambda freezes the environment.
- A sink that throws, rejects, or never settles cannot change or delay the response.

### Serving metrics

With `metrics: true`, every event gets a `metrics` object (`marque.metrics.v1`). Without analytics the option does nothing: no clock is read, and core gets no observer. It never changes a response.

| Field | Value |
| --- | --- |
| `format` | `html` or `markdown` for `compact`, otherwise `null`. `markdown: true` alone also adds it, for requests that core handled. With `observeAgents`, `format` is a field of the event itself, and `metrics` is there only with `metrics: true` |
| `processingUs` | Elapsed time from core's `onProcessingStart` until `core.optimize()` settles, from `process.hrtime.bigint()`, in whole microseconds and at least 1. Core calls that hook after it has read the whole origin body, so this excludes the wait for the origin's response headers, the body download, the envelope, and the queue. `null` when the hook did not run (request or response not eligible, failed read, empty body, page over core's size limit, or a `core` without the hook), core did not finish in time, the page came from the [page cache](#page-cache), or the clock failed |
| `region` | `region` from `deps`, or `AWS_REGION`. Never a request header |
| `compression`, `compressedBytesBefore`, `compressedBytesAfter` | Always `null` |

### Stage timing

With `timingSampleRate` above 0 (a number from 0 to 1, or a `TypeError`) and `onTiming`, `timingJsonLog: true`, or both, a random share of the requests that reach the origin step gives one frozen `marque.aws.timing.v1` summary each. `onTiming(summary)` receives it, and `timingJsonLog` writes it as one JSON line through `writeLine`. `MARQUE_TIMING_SAMPLE_RATE` sets the rate and the JSON lines. Otherwise no clock is read, no random number is drawn, and core gets no `onTimings`.

| Field | Value |
| --- | --- |
| `schema`, `ts` | `marque.aws.timing.v1`, and the time in UTC to the second |
| `page` | The page ID of the analytics events, or `null` for a path that is not a safe one |
| `result`, `format` | `compact`, `original`, or `error`. `html` or `markdown` for `compact`, otherwise `null` |
| `cache` | `off`, `bypass`, `miss`, `hit`, `revalidated`, or `coalesced` |
| `preloaded` | `true` when a `304` confirmed a preloaded page for the first time |
| `originStatus`, `originFetches` | The status of the last fetch, or `null` when it did not answer or there was none, and the number of fetches |
| `totalUs` | The whole origin step: cache, fetches, core, and the envelope |
| `originHeadersUs` | From each fetch to its response headers, added up. `null` unless that is known for every fetch |
| `bodyReadUs` | From the headers to the end of the body. `null` without a body, on an error, and for a `core` without `onProcessingStart` |
| `compactUs`, `cssUs`, `actionsUs`, `markdownUs` | The stages that core reports through [`onTimings`](../../core/README.md) |

- **Durations** are positive whole numbers of microseconds, or `null` when a step did not happen or its time is not known. Never `0`.
- **Core's four stages are exclusive.** No time is in two of them, so any one can be the longest, and each is at most `totalUs`, apart from rounding.
- **A diagnostic never affects a page.** A clock that fails makes only the durations that needed it `null`, here and in `processingUs`. A hook or writer that throws or rejects is ignored, and nothing waits for either.
- **No request data.** There is no URL, query, header, user agent, cookie, address, request ID, or error text in a summary. The other event schemas do not change.

### Action exposures

Off by default. With `actions`, analytics, and at least one valid `actionIds` entry, the handler also emits one `marque.action.v1` event with `stage: "exposure"` for each mapped action in a page that it served. Without any of the three, core gets no `onActionDelivery` and nothing is emitted.

- **Where the aliases come from.** `deps.actionIds`, an object or a `Map` from endpoint path to alias, replaces everything else, also when it is empty. Without it, `analytics.actionIds` and `MARQUE_ACTION_IDS` are merged, and the variable wins. `MARQUE_ANALYTICS_ENABLED=false` ignores the variable.
- **Invalid settings never throw** and are never `config-invalid`. An entry counts only when it is the object's own, its key is a safe root-relative path, and its alias matches `/^[a-z][a-z0-9_-]{0,63}$/`. Inherited keys, a getter that throws, an array, `null`, and invalid JSON add nothing.
- **Only finalized responses count.** `onActionDelivery` only remembers what core reports. The events are recorded after the final envelope exists, and only for a rewrite. When core throws, declines, or runs out of time, or the envelope is over a size limit, they are discarded.
- **Never the endpoint.** An action without an alias emits nothing. A core that reports an endpoint twice counts once, and one request has at most 8 exposures.
- **Independent of the event for the response**, which stays the same. A client served through `markdownByAccept` has `reader: null`, and is recorded even while `observeAgents` is off and there is no other event. Internal subrequests are not.
- **One timestamp.** All events of a request have the same `ts`, that of the response's event when there is one.
- **The same destinations.** The sinks, JSON lines, labels, and page IDs are those of the other events, and so is the durable queue.

## Durable analytics

Off by default. With `durableAnalytics` or `MARQUE_ANALYTICS_DURABLE_MODE` set, the handler queues the request's events, the same as above, and waits for the queue to confirm them before returning the response. This is the only analytics a response ever waits for.

```js
import { configFromEnv, createHandler } from "./handler.mjs";

export const handler = createHandler({
  ...configFromEnv(),
  durableAnalytics: { queueUrl: process.env.QUEUE_URL, onError: ({ reason }) => console.warn("analytics", reason) },
});
```

| Option | Meaning |
| --- | --- |
| `transport` | `sqs` (default) or `sns` |
| `queueUrl`, `topicArn` | The target. A function is read for each event |
| `sendMessage`, `publish` | Your own call instead of the SDK. It must resolve to the AWS response with its `MessageId` |
| `client`, `loadSdk`, `region`, `endpoint`, `allowLoopbackHttp` | How to reach AWS. By default the SDK v3 client in the Lambda runtime |
| `queue` | Any other [queue driver](../../analytics/QUEUE.md#write-your-own-driver), instead of all of the above |
| `enqueueTimeoutMs` | Longest wait, 1 to 5000 (default 1000) |
| `minRemainingMs` | Lambda time kept for returning the page (default 250) |
| `maxRetries` | Extra attempts within the same wait, 0 to 5 (default 0) |
| `onResult`, `onSuccess`, `onError` | Receive the diagnostic below |

These options win over the environment one by one. `durableAnalytics: false` turns off both.

- **The response never changes.** The envelope is final before the event is queued. A queue outage, a refused call, a timeout, a bad setting, and a hook that throws all leave it byte for byte the same, and none of them can reject the handler.
- **The wait is bounded, once for each request.** With [action exposures](#action-exposures) a request can have several events. They are sent at the same time and share one wait. It ends after `enqueueTimeoutMs`, or `minRemainingMs` before `context.getRemainingTimeInMillis()` runs out, whichever is first. Loading the queue modules and the SDK counts. When no time is left, nothing is sent and the response is returned at once. When the wait ends during a send, that send is aborted. It may still have reached the queue.
- **Only a `MessageId` confirms.** Without one the event counts as lost, with `queue_unconfirmed_ack`.
- **A bad queue setting does not stop serving.** Each event then fails with `queue_misconfigured`, unlike the `500 config-invalid` of the serving settings.

Every event gets one diagnostic: `{ ok, outcome, reason, attempts, retries, retryable, durationMs, idempotencyKey, messageId, driver }`. `reason` is `enqueued` or a `QUEUE_PRODUCER_REASONS` code from [`analytics/queue.mjs`](../../analytics/queue.mjs), never error text. `attempts: 0` means that nothing was sent.

Durable analytics that was turned on by the environment writes one `console.error` line for each lost event, unless you pass `onError` or `onResult`:

```json
{"source":"marque-aws-reader","level":"error","code":"analytics_enqueue_failed","driver":"sqs","reason":"queue_auth_failed","retryable":false,"timedOut":false,"attempts":1}
```

It holds these fixed fields only, and never a page, queue URL, ARN, key, message ID, or error text. `timedOut` is also `true` when too little Lambda time was left to try. With `durableAnalytics` alone, nothing is logged by default.

### Consumer

[`consumer.mjs`](consumer.mjs) is the SQS side, packaged as its own Lambda (`consumer.handler`). Its header comments document every option and variable.

- It takes an SQS event and returns `{ batchItemFailures }`. The event source mapping needs `FunctionResponseTypes: [ReportBatchItemFailures]`, or SQS deletes failed events too.
- A record is left out of `batchItemFailures` only after the collector answered `200`, `201`, or `204` and echoed its `Idempotency-Key`, or PostHog answered `200` and confirmed the event in the body. Everything else stays in the queue, including records the consumer cannot read and every record of a batch it cannot start. Your `RedrivePolicy` moves them to the dead-letter queue.
- It has one destination: `MARQUE_ANALYTICS_DESTINATION` is `collector` (default) or `posthog`. An unknown value, a missing setting, or a setting of the other destination keeps every record as `config_invalid`, and nothing is sent. `analytics/posthog.mjs` is loaded only for `posthog`.
- With `posthog`, each receive makes one attempt (`MARQUE_ANALYTICS_HTTP_MAX_RETRIES` defaults to 0), and the event's `uuid` comes from its stored key. In code, pass `createSink: (options) => createPostHogSink({ ...options, host, siteId })` in place of `collectorUrl`, with `isValidToken: isValidPostHogProjectToken`.
- SQS retries a failed record after the queue's visibility timeout. The template leaves it that way (`AnalyticsQueueVisibilityTimeoutSeconds`): it passes no `changeVisibility` and grants no `sqs:ChangeMessageVisibility`. With your own `changeVisibility`, each retry gets its own delay: `defaultRetryDelayMs`, doubled for each delivery, or the collector's `Retry-After` if that is longer. `Retry-After: 0` therefore never means an immediate retry. The delay is capped at `maxRetryDelayMs` (default 60 seconds), rounded up to whole seconds, and never above SQS's 12 hours.
- It stops `minRemainingMs` (default 2000) before the Lambda timeout and reports what is not finished.
- The token comes from Secrets Manager and is cached for 5 minutes. After a `401` or `403`, or PostHog's `400` for a bad token, it is read again, at most once every 10 seconds. A refused token is not used again if that read fails.
- It never throws. Each batch with a failure writes one `console.error` line of fixed codes and counts (`source: "marque-analytics-consumer"`). See the [README](README.md#what-the-page-waits-for).

## Template and packaging requirements

These constraints are enforced by [`template.yaml`](template.yaml) and [`scripts/build.mjs`](scripts/build.mjs).

- Configure the Function URL with `AuthType: AWS_IAM` and `InvokeMode: BUFFERED`.
- Grant both `lambda:InvokeFunctionUrl` (with `FunctionUrlAuthType: AWS_IAM`) and `lambda:InvokeFunction` to `cloudfront.amazonaws.com`, scoped with `ArnLike: { "AWS:SourceArn": "arn:aws:cloudfront::<account>:distribution/<id>" }`.
- Configure CloudFront OAC with origin type `lambda` and signing behavior `always`.
- Pin `LoggingConfig: LogFormat: Text` so analytics lines reach CloudWatch Logs unwrapped.
- Run arm64 Lambda on `nodejs22.x` or `nodejs24.x`, handler `handler.handler`, zero provisioned concurrency, and a Lambda timeout greater than `MARQUE_ORIGIN_TIMEOUT_MS`, plus the enqueue timeout and `minRemainingMs` with durable analytics (the template uses 15 s instead of 10 s).
- Allow `SiteActions=true` only in a template built with `--actions`, and refuse it without `PublicSiteOrigin` (`Rules`). It sets `MARQUE_ACTIONS_ENABLED`, whose template default is `false`. `FetchHtmlForActions` sets `MARQUE_FETCH_HTML_FOR_ACTIONS`, also `false` by default, and every build allows it. Deploy the template and the Lambda from the same build.
- `ActionIds` sets `MARQUE_ACTION_IDS`, and its default `{}` is off. The rule `ActionIdsNeedAnalytics` refuses any other non-empty value without `AnalyticsJson=true` or `AnalyticsDurable=true`. It does not ask for `SiteActions=true`, so `SiteActions=false` alone is still a complete rollback.
- `ReaderCache`, `ReaderCachePreload`, `ReaderCacheMaxTtlMs`, `ReaderCacheMaxStaleRevalidateMs`, and `TimingSampleRate` set `MARQUE_CACHE`, `MARQUE_CACHE_PRELOAD`, `MARQUE_CACHE_MAX_TTL_MS`, `MARQUE_CACHE_MAX_STALE_REVALIDATE_MS`, and `MARQUE_TIMING_SAMPLE_RATE` on the reader function only. Their defaults are `false`, `true`, empty, empty, and `0`, their patterns allow only the ranges above, and none adds a resource. `ReaderCache=false` alone is a complete rollback.
- Stage only `cache/index.mjs`, `policy.mjs`, `memory.mjs`, and `front.mjs` in the reader's zip, and nothing of `cache/` in the consumer's. `cacheRuntimeClosure()` refuses any other import, so a shared store's driver can never be bundled by accident.
- Verify extracted zip bundles by running the contract suite with `MARQUE_LAMBDA_URL_V2_SUBJECT` set to the extracted `handler.mjs`.

## Operational notes

- The CloudFront viewer-request function runs ahead of OAC signing and routes every credentialed viewer request directly to the site origin. Requiring `x-marque-variant: reader` for a rewrite behind OAC prevents unvetted requests from optimizing, and `x-marque-viewer-credentials` remains available as an optional defense-in-depth signal for custom topologies.
- Outbound pass-through fetches are anonymous, which is valid because `paths` contains public routes only.
- Site origins that filter requests by `User-Agent` must allow `Marque-Origin-Fetch/1`.
- Paths containing `%` are rejected at configuration time.
- Live AWS smoke checks still need to confirm the exact `authorizer.iam` fields AWS populates for OAC calls and whether Lambda strips `x-amz-*` transport headers alongside `authorization` (though `handler.mjs` already accepts any populated IAM identity field and never relays `x-amz-*` upstream).
