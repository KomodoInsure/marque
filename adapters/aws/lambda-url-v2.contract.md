# AWS Layer 2: Lambda Function URL handler (payload format 2.0)

Status: **Wave 2, production handler.**

| File | Role |
|---|---|
| [handler.mjs](handler.mjs) | Production handler. Exports `handler` (the Lambda entrypoint) and `createHandler(deps)` |
| [lambda-url-v2.fixtures.mjs](lambda-url-v2.fixtures.mjs) | Event, origin and fetch fixtures, plus validators. It contains no handler or core stand-ins |
| [lambda-url-v2.contract.test.mjs](lambda-url-v2.contract.test.mjs) | Contract suite. It runs `handler.mjs` against the **real** `core/` |
| [package.json](package.json) | Zero dependencies, `#marque/core` subpath imports, build/test scripts |

```sh
node --test adapters/aws/lambda-url-v2.contract.test.mjs                 # repo checkout
MARQUE_LAMBDA_URL_V2_SUBJECT=/tmp/zip/handler.mjs \
  node --test adapters/aws/lambda-url-v2.contract.test.mjs               # extracted Lambda zip
```

The behavior follows [examples/agent-edge/worker.mjs](../../examples/agent-edge/worker.mjs)
and `core/`. The Lambda never transforms a page that core would leave alone. Anything it
can't handle comes back either as the origin body unchanged or as a clean
`private, no-store` error. **Behind OAC, no Lambda response is ever shared-cacheable**
(see "Private partition invariant" below).

## Runtime and packaging

- `export async function handler(event)` takes one argument and uses no callback. It runs
  on `nodejs22.x` and `nodejs24.x` as ESM, with no native or npm dependencies.
  Configuration is read lazily from `process.env` on the first call, and again only if
  those variables change. Importing the module never throws.
- `createHandler(deps)` validates configuration once. `deps` is
  `{ originBaseUrl, paths, timeoutMs?, maxResponseBytes?, requireServiceAuth?, functionUrlDomain?, core?, fetch? }`.
  `core` defaults to the real core, and `fetch` defaults to `globalThis.fetch`, which is
  resolved on each call.
- **How core is resolved.** The handler imports `#marque/core` and `#marque/core/policy`.
  `package.json` maps them to `./core/index.mjs` and `./core/policy.mjs`.
  - Node rejects `imports` targets that leave the package (`"../../core/..."` throws
    `ERR_INVALID_PACKAGE_TARGET`), so the targets point at `./core/` inside the package.
  - **Zip layout:** `handler.mjs`, `package.json` and `core/*.mjs` (tests excluded) sit at
    the zip root, and the Lambda handler string is `handler.handler`.
  - **Repo checkout:** `adapters/aws/core/` doesn't exist, so the import fails with a
    resolution error and the handler falls back to `../../core/`.
  - Both modules are always loaded from the same copy. Any error that isn't a resolution
    error is rethrown.
  - The suite passes 115/115 in both layouts. I ran it against a simulated zip outside the
    checkout.
- Core APIs used are `shouldOptimize`, `optimize`, `isReader`, `DEFAULT_MAX_BYTES` and
  `UNSAFE_REQUEST_HEADERS` from `core/index.mjs`, and `CDN_CACHE_HEADERS`, `directives`
  and `responseEligibility` from `core/policy.mjs`. `handler.mjs` doesn't duplicate any
  core regex or header list.

### Environment

| Variable | Meaning |
|---|---|
| `MARQUE_ORIGIN_BASE_URL` | Required. `https://host[/prefix]` |
| `MARQUE_PUBLIC_PATHS` | Required. A JSON array, or comma-separated exact paths |
| `MARQUE_ORIGIN_TIMEOUT_MS` | Optional integer from 1 to 60000. Default 5000 |
| `MARQUE_MAX_RESPONSE_BYTES` | Optional integer from 1 to 4500000. Default 4194304 (4 MiB) |
| `MARQUE_REQUIRE_SERVICE_AUTH` | Optional: `true` (default) or `false` (local/dev only) |
| `MARQUE_FUNCTION_URL_DOMAIN` | Optional. An extra self-loop guard |

If the configuration is missing or invalid, the handler returns `500 config-invalid` and
writes one `console.error` line containing the message only. It never fetches anything in
that state.

## Event mapping (payload format 2.0 in)

| Event field | Use |
|---|---|
| `version`, `rawPath`, `requestContext.http.method` | `version` must be `"2.0"` and `rawPath` must start with `/`. Otherwise the handler returns `400 invalid-event` |
| `rawPath` | Exact, case-sensitive match against `paths`. It is never normalized or decoded |
| `rawQueryString` | Non-empty means pass-through, and the query is kept on the origin URL. A bare `?` arrives as `""`, so no URL ever gets a trailing `?` |
| `headers` | Lowercased. Only the allowlist goes to the origin |
| `cookies[]` | Any entry is a viewer credential. Entries are merged into `cookie` on the core `Request` |
| `requestContext.authorizer.iam` | Evidence of IAM service auth (see the matrix below) |
| `requestContext.domainName` | Used only for the self-loop check. It never becomes the origin |
| `body`, `isBase64Encoded` | Ignored. Only GET and HEAD are served, and no origin fetch carries a body |

## Response mapping (payload format 2.0 out)

The response is `{ statusCode, headers, cookies?, body, isBase64Encoded }`, with no other
fields. `assertValidLambdaUrlV2Response` checks this shape.

- `headers` keys are lowercase tokens and values contain no CR or LF. `set-cookie` never
  appears in `headers`. Each `Set-Cookie` value becomes its own entry in top-level
  `cookies[]`, taken from `Headers#getSetCookie()`.
- `content-length` and hop-by-hop headers are always dropped. The outbound request sends
  `accept-encoding: identity`.
- `content-encoding` depends on the body. `fetch()` decodes `gzip`, `deflate`, `br` and
  `zstd` but keeps the header, so the header alone proves nothing.
  `isRawEncodedBody(contentEncoding, bytes)` checks the outermost coding's magic bytes
  instead (gzip `1f 8b`, zstd `28 b5 2f fd`, a zlib header for deflate). Codings that
  `fetch()` doesn't decode are always treated as raw.
  - **Rewritten, or decoded by `fetch()`:** `content-encoding` is dropped, so the viewer
    never tries to gunzip plain UTF-8.
  - **Raw, undecoded pass-through:** `content-encoding` is kept and the exact bytes go out
    as base64 (`isBase64Encoded: true`). Core sniffs these bytes and declines.
- Rewrites, and textual bodies that are valid UTF-8, are sent as strings with
  `isBase64Encoded: false`. Everything else (binary data, non-UTF-8 text) is base64 with
  `isBase64Encoded: true`. HEAD responses have an empty body.

## Service auth vs viewer auth

AWS documents that for IAM-authorized Function URLs, Lambda validates the signed request
and **removes the `Authorization` header** before invoking the function. Lambda fills in
`requestContext.authorizer.iam` instead. The handler therefore never expects to see a
SigV4 `authorization` header.

`serviceAuth` is true when `authorizer.iam` is an object with a non-empty string in
`accountId`, `userArn`, `callerId`, `callerIdentity`, `userId` or `accessKey` (some AWS
docs name the field `callerIdentity`), **and** `authorization` is
either absent (the real AWS behavior) or starts with the case-sensitive prefix
`"AWS4-HMAC-SHA256 "` (a local proxy that passes it through).

| Event | `mode` / `serviceAuth` | Result (`requireServiceAuth: true`, the default) |
|---|---|---|
| iam, no `authorization` (real `AWS_IAM`) | `oac-service` / true | May optimize. `x-amz-*` headers are stripped before core |
| iam + `AWS4-HMAC-SHA256 …` (proxy) | `oac-service` / true | May optimize. `authorization` and `x-amz-*` are stripped before core |
| no iam + any `authorization`, including spoofed SigV4 | `viewer-credentials` / false | `403 service-auth-required`, zero fetch |
| iam + `Bearer`/`Basic`/`Digest`, lowercase `aws4-hmac-sha256`, or an empty `authorization` | `viewer-credentials` / false | `403`, zero fetch |
| `x-amz-security-token` without iam | `viewer-credentials` / false | `403`, zero fetch |
| no iam (or `iam: {}`), no credentials | `anonymous` / false | `403`, zero fetch |
| service auth + `cookies[]`, `cookie`, `proxy-authorization`, `poppy-session` or `x-marque-viewer-credentials` | `viewer-credentials` / true | Pass-through without optimization. Credentials are never forwarded |

`requireServiceAuth: false` is for local and dev use only. Each `viewer-credentials` row
then becomes a pass-through without optimization, and credentials are still never
forwarded.

## Fixed origin, mixed content and loop guard

These checks run at config time, in `validateLambdaUrlConfig`, and throw a `TypeError`:

- `originBaseUrl` must use **`https://`**: `http://` is rejected as mixed content. It can't contain userinfo, a query or a fragment. An optional path prefix is allowed.
- The origin host can't be `localhost`, an IP literal, `*.lambda-url.<region>.on.aws`, or `functionUrlDomain`.
- Each entry in `paths` must start with `/` and be at most `MAX_PUBLIC_PATH_LENGTH = 255` characters (CloudFront's `PathPattern` limit). It can't contain `//` anywhere, `.` or `..` segments, `*` (paths are exact, never wildcards), `?`, `#`, `%`, `\`, whitespace or control characters. `/` and `/docs/api` are valid.

These checks run on each request, in this order. None of the first five fetches anything:

1. An incoming `x-marque-origin-fetch` header returns `508 loop-detected`.
2. If `requestContext.domainName` equals the origin host, the request returns `500 origin-misconfigured`.
3. A method other than GET or HEAD returns `405`, with `allow: GET, HEAD`.
4. A `rawPath` that isn't enrolled returns `404 path-not-enrolled`.
5. An event without service auth returns `403 service-auth-required` when `requireServiceAuth` is on.
6. The origin URL is `origin + pathPrefix + rawPath [+ "?" + rawQueryString]`. After it is built, its origin is checked again against the configured origin. Core's `Request` uses `origin + rawPath`, without the prefix, so core's exact path match sees the public path.
7. The handler calls `fetch(url, { method, headers, redirect: "manual", signal })`. A ref'd `AbortController` timer bounds the fetch, `core.optimize` and the body read, and returns `504` on expiry.
8. A 3xx response is never followed. It is returned unchanged, with `location` intact, and is never optimized.

### Outbound origin request headers

| Header | Rule |
|---|---|
| `accept`, `accept-language` | Copied from the viewer. These are the only allowlisted headers |
| `user-agent` | Always `Marque-Origin-Fetch/1`. Core's `isReader` is false for it, so a loop back through CloudFront can't route to the Lambda again |
| `accept-encoding` | Always `identity` |
| `x-marque-origin-fetch` | Always `1` |
| Everything else | Never sent. This covers every viewer credential, every `x-amz-*` header (including `x-amz-cf-id`), every header in core's `UNSAFE_REQUEST_HEADERS` (including `range`, `if-range` and the 7 framework headers), `x-marque-variant`, `host`, `x-forwarded-*`, `forwarded`, `via` and `cache-control` |

A clean OAC reader request is optimized, and nothing about its auth reaches the origin.
That covers both the `AWS_IAM` shape (no `authorization`) and the proxy shape
(`authorization: AWS4-HMAC-SHA256 …` with `iam`). In both, `authorization` and every
`x-amz-*` header are absent from the request Kestrel's `fetchOrigin` receives, and from
what core sees. The suite also checks an event that is service-authenticated, with and
without the SigV4 header, and also carries every viewer credential plus `if-range` and `x-amz-cf-id`.
It runs against the recording fetch and against Kestrel's `fetchOrigin`, and asserts that
none of those header names or secret values reach the origin.

## Optimization

A request is optimized only if every condition below holds. Otherwise the origin body is
returned unchanged. Its headers follow the private partition invariant below.

- **Request (adapter):**
  - The method is GET and `rawQueryString` is empty.
  - There are no viewer credentials. Credential headers are decided by the auth matrix, so
    service auth doesn't count against eligibility.
  - None of `NON_CREDENTIAL_BYPASS_HEADERS` is present. That list is derived only from
    core's `UNSAFE_REQUEST_HEADERS`, minus credentials. Core's list now includes the 7
    framework headers (`rsc`, `next-router-state-tree`, `next-router-prefetch`,
    `next-router-segment-prefetch`, `next-action`, `x-nextjs-data`,
    `x-middleware-subrequest`), so the handler keeps no copy. The suite still lists all 7
    as literals, checks that core contains them, and checks that each is bypassed and never
    forwarded.
  - `hasUnsafeRequestCacheControl(cache-control)` is false. It refuses a **parsed**
    `no-transform` directive and any value that core's `parseDirectives` marks
    `malformed` (strict RFC 9111 §5.2; see core parity below).
    - For well-formed values this matches core's `directives()` and the Layer 1 router
      exactly. A well-formed
      quoted value that only mentions it, such as `ext="a, no-transform"`, is **not**
      `no-transform` in any layer, so it is optimized.
    - An earlier raw-substring check disagreed with Layer 1. Layer 1 would route such a
      request to the Lambda, and the Lambda would then return the unoptimized page with
      `public` caching into the reader partition.
  - **Router variant.** When `x-marque-variant` is present, it must be exactly `reader`.
    When `requireServiceAuth` is true, which covers every OAC deployment, it is
    **required**. Behind OAC, the CloudFront origin request policy strips viewer signals
    (`Cookie`, `Range`, framework headers) before Lambda sees them. Without the Layer 1
    router's verdict, the Lambda therefore can't prove the viewer request was safe, so it
    passes the page through unchanged.
  - `core.isReader(ua)` is true.
- **Request (core):** `core.shouldOptimize(coreRequest, paths)` returns true.
- **Origin response:** `isOptimizableOriginResponse(response, optimizeMaxBytes)` is true.
  That is core's `responseEligibility` plus a refusal of malformed quoting in
  `Cache-Control` or any CDN override header (see core parity below), so the adapter checks
  it as well as core. It
  rejects `private`, `no-store` or `no-transform` in `Cache-Control` and in every CDN
  override header (for example `Vercel-CDN-Cache-Control: private` or
  `Edge-Control: no-store`), and it rejects `Signature` and `Signature-Input`.
- **Optimize cap:** `optimizeMaxBytes = min(core.DEFAULT_MAX_BYTES, maxResponseBytes)`.
- **Rewrite:** `core.optimize(coreRequest, response, paths, { maxBytes: optimizeMaxBytes })`
  runs on the response while the handler keeps a clone of the original. A tighter
  `maxResponseBytes` therefore also bounds core's gate and its internal clone read.
- **Detection without object identity:** `isRewrittenResponse(result)` requires status
  200, `cache-control` directives containing `private` and `no-store` but not `public`, and
  `vary` containing `User-Agent` or `*`.
  - `optimize` only runs on responses whose `cache-control` is `public` without `private`
    or `no-store`, so a decline can never look like a rewrite, even when a wrapper rebuilds
    the `Response` or changes its body.
  - On a decline, an exception or a timeout, the handler returns the clone of the original.
  - On a rewrite, it keeps core's `cache-control` and `vary`. As defense in depth it
    deletes `CDN_CACHE_HEADERS`, `expires`, `age`, `pragma` and `set-cookie` again, so a
    custom core that leaves them behind doesn't leak them. Core has already removed
    `STALE_HEADERS` (validators, digests, `expires`, `age`, `pragma`, and the
    `cdn`/`cloudflare`/`vercel`/`surrogate`/`edge` controls).
  - Outside the private partition, it never overwrites `cache-control` on a response that
    wasn't rewritten.

### Private partition invariant

A response is in the private partition when `requireServiceAuth` is true (every OAC
deployment) **or** the request carries `x-marque-variant: reader`. Such a response can be
stored under CloudFront's `reader` cache key, so **every** response from the handler is
`cache-control: private, no-store`, with all `CDN_CACHE_HEADERS`, `expires`, `age` and
`pragma` removed. That includes:

- unoptimized fallbacks: core declined or threw, an ineligible origin response
  (`private`, 404, 500, JSON, `Set-Cookie`, `Signature`), HTML over 1 MiB, malformed or
  `no-transform` request `Cache-Control`, a non-reader UA, a bypass header, or viewer
  credentials;
- origin 3xx responses, which keep their `location`;
- raw encoded bodies.

Otherwise, unchanged origin content poisons the reader partition. A transient core error,
for example, would leave the unoptimized page cached for every reader under the origin's
`public` lifetime. Only standalone direct mode (`requireServiceAuth: false` and no reader
variant) passes the origin's `Cache-Control` and CDN headers through unchanged.

### Core parity: one directive grammar (`parseDirectives`)

`core/policy.mjs` now exports `parseDirectives(value)`, which returns
`{ names, malformed }` and implements the strict RFC 9111 §5.2 grammar. `handler.mjs`
re-exports it from `#marque/core/policy` and no longer keeps a parser of its own. If the
loaded core lacks it, the module refuses to start.

- `hasMalformedQuotes(value)` is `parseDirectives(value).malformed`. It is kept as an export
  for compatibility.
- `hasUnsafeRequestCacheControl(value)` is `malformed || names.has("no-transform")`.
- `isOptimizableOriginResponse` refuses a `malformed` `Cache-Control` or `CDN_CACHE_HEADERS`
  value, on top of core's `responseEligibility`.

**The grammar.** Optional whitespace is allowed around `=`, so `ext= "a"` is valid. Quoted
commas are allowed, as in `ext="a, no-transform", max-age=0` and
`ext="a\"b, c", max-age=0`. Core marks a value `malformed` (fail closed) when it has:

| Rejected shape | Examples |
|---|---|
| Empty value | `ext=` |
| Non-tchar name | `public, "private"`, `"` |
| Quote in the middle of a token | `public, ext=a"b, private, c"d`, `a"=b` |
| Anything after a closing quote | `ext="x"y`, `ext="x" y, public`, `public, ext="unclosed, private, other="unclosed` |
| Unclosed quote | `ext="unclosed`, `ext="unclosed, no-transform` |
| Dangling escape | `ext="a\` |

**Parity is now complete.** The suite checks four things:

- `hasMalformedQuotes` and `hasUnsafeRequestCacheControl` equal the `parseDirectives`
  result on a corpus of valid and malformed values;
- the handler's `parseDirectives` is core's function itself, not a copy;
- the real core refuses the even-count shapes on both sides: `shouldOptimize` is false for
  requests, and `responseEligibility` is null for `Cache-Control`, `CDN-Cache-Control` and
  `Vercel-CDN-Cache-Control`;
- `ext= "a"` still optimizes end to end.

The handler's own gates stay in place as defense in depth. Tests with a core forced to say
"eligible" still show them refusing malformed values without help from core's gate.

## Response size limits

Buffered Function URLs cap the **serialized JSON response envelope** at 6,291,456 bytes.
The raw body is not what counts.

- **Envelope cap:** before returning, `toLambdaResponse` measures
  `Buffer.byteLength(JSON.stringify(response))`. Anything over
  `LAMBDA_URL_MAX_ENVELOPE_BYTES = 6_000_000`, a margin under AWS's limit, returns
  `502 response-too-large` (`private, no-store`). This catches the two ways a body that
  fits `maxResponseBytes` still overflows:
  - **base64:** binary bodies grow by 4/3. 4,500,000 bytes become 6,000,000 bytes of
    base64, which is over the cap once the envelope is added.
  - **JSON escaping:** every `"` becomes `\"`. About 3.5 MB of quote characters, within
    the default 4 MiB, serializes to about 7 MB.
- **Body limit:** `maxResponseBytes` defaults to 4 MiB and is capped at
  `MAX_RESPONSE_BYTES_LIMIT = 4_500_000`, above which no base64 body can fit.
- **Declared too large:** a `Content-Length` above the limit cancels the body and returns
  `502 response-too-large`.
- **Streamed too large:** for chunked responses without `Content-Length`, the body is read
  with a streaming cap. On overflow the stream is cancelled and the handler returns `502
  response-too-large`.
- **Smaller than core's limit:** if `maxResponseBytes` is below 1 MiB, core is given that
  same cap, and a page over it returns `502 response-too-large` before core runs.
- **Between the limits:** HTML larger than core's `DEFAULT_MAX_BYTES` (1 MiB) but within
  `maxResponseBytes` passes through unoptimized. If `Content-Length` is declared, core's
  response gate refuses it; if not, core's capped read declines it.

## Kestrel sample site (`integration/site/origin.mjs`, read-only)

The suite runs against the offline mirror and against the real `fetchOrigin` when it is
present (it skips otherwise), using the real core.

| Route | Origin response | Enrolled | Result |
|---|---|---|---|
| `/pricing`, `/guides/migration` | 200, public HTML with `cdn-`/`vercel-cdn-`/`surrogate-control`, `etag`, `last-modified`, `accept-ranges`, `content-length` | yes | Optimized by the real core. Those headers are gone, `cache-control` is `private, no-store`, and `vary` is `Accept-Encoding, User-Agent` |
| `/pricing-estimator` | public HTML | no: hidden prices | `404`, zero fetch |
| `/app` | public HTML | no: JS shell | `404`, zero fetch |
| `/account` | private, `Set-Cookie: kestrel_session=…` | no | `404`, zero fetch. If enrolled by mistake, it passes through with `cookies[]` and `private, no-store`, and core is never called |
| `/old-pricing` | 301 to `/pricing` | no | `404`, zero fetch. If enrolled by mistake, it returns the 301 unfollowed with `location` intact, and its `public, max-age=86400` becomes `private, no-store` (private partition) |

`/app` and `/pricing-estimator` pass core's response gates, so **only the path list keeps
them out**. The parity test matches status codes, headers (apart from the CDN override
set, which must be a subset of core's `CDN_CACHE_HEADERS`) and gate results between the
mirror and the real module.

## Error responses

Every error response has `content-type: text/plain; charset=utf-8`,
`cache-control: private, no-store`, `x-content-type-options: nosniff` and
`x-marque-fail-safe: <reason>`. The body is the generic status text, with no internals.

| Reason | Status |
|---|---|
| `invalid-event` | 400 |
| `service-auth-required` | 403 |
| `path-not-enrolled` | 404 |
| `method-not-allowed` | 405 |
| `origin-misconfigured` | 500 |
| `config-invalid` | 500 |
| `upstream-error` (network failure or broken stream) | 502 |
| `response-too-large` | 502 |
| `upstream-timeout` | 504 |
| `loop-detected` | 508 |

## IaC requirements (owned by peers: `template.yaml`, `scripts/build.mjs`)

- **Function URL:** `AuthType: AWS_IAM` with `InvokeMode: BUFFERED`.
- **Resource-based policy:** grant **both** `lambda:InvokeFunctionUrl` (with
  `FunctionUrlAuthType: AWS_IAM`) **and** `lambda:InvokeFunction` to principal
  `cloudfront.amazonaws.com`, each with
  `ArnLike: { "AWS:SourceArn": "arn:aws:cloudfront::<account>:distribution/<id>" }`.
- **OAC:** origin type `lambda`, signing behavior `always`.
- **Function:** runtime `nodejs22.x` or `nodejs24.x` on arm64, with handler
  `handler.handler`. Use no provisioned concurrency, so it scales to zero. Set the function
  timeout above `MARQUE_ORIGIN_TIMEOUT_MS` and set the environment variables listed above.
- **Build:** produce the zip layout described under packaging, then rerun this suite with
  `MARQUE_LAMBDA_URL_V2_SUBJECT` pointing at the extracted `handler.mjs`.

## Open notes

1. **Credentialed requests never reach the Lambda (Layer 1).** Layer 2 also refuses to
   optimize unless the request carries `x-marque-variant: reader`, which the Layer 1 Cache
   Policy forwards. With OAC signing set to
   `always`, CloudFront overwrites the viewer's `Authorization`, and Lambda strips the
   SigV4 one. Layer 1's viewer-request router ([README.md](README.md)) runs before OAC
   signing and keeps every credentialed request on the default site origin.
   `x-marque-viewer-credentials` remains an optional defense-in-depth signal for custom
   topologies.
2. **Pass-through fetches are anonymous.** This is correct only because `paths` lists
   public pages.
3. **Fixed outbound User-Agent.** Origins that apply bot rules by UA must allowlist
   `Marque-Origin-Fetch/1`.
4. **Two assumptions need one real OAC event, captured in a smoke test with secrets
   redacted.**
   - It isn't verified whether Lambda also strips `x-amz-*` transport headers. The handler
     strips and never forwards them either way.
   - The exact shape of `authorizer.iam` for OAC is unconfirmed. The fixture values are
     illustrative, and only the presence of an identity field is in the contract.
5. **Paths containing `%`** are rejected at config time.
