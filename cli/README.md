# marque check

Operator CLI that runs one public page through Marque's core optimizer
(`core.optimize`, the same code every adapter runs) and checks whether that
exact path is ready to enroll. It covers markup and policy only, so verify live
cache and staging behavior separately. It never rewrites HTML itself, never publishes,
never writes to Git, and needs nothing beyond Node 22+.

The same binary also has [`marque report`](#marque-report), which summarizes
the analytics events a deployed adapter records.

```sh
marque check <http(s)-url> [options]
marque check --file <path> [--public] [options]
marque check --help

# from a checkout
node cli/check.mjs check https://www.example.com/pricing
```

## What it does

- **URL mode** sends one read-only `GET` with only a `User-Agent` header
  (default `Claude-User/1.0`): no cookies, no `Authorization`, no other headers.
  Redirects are never followed. Before any body byte is read, the CLI runs
  core's own policy checks (`requestEligibility` and
  `inspectResponseEligibility` from `core/policy.mjs`): status, `Content-Type`
  and charset, `Set-Cookie`, signatures, RFC 9111 `Cache-Control`, CDN cache
  headers and `Content-Length`. An ineligible response goes to `core.optimize`
  unread, its body is cancelled, and the result is `bypass` (exit 3) with
  core's reason, whatever its size. For example, a 5 MB `no-store` or
  `application/pdf` response is `cache_control_forbidden` / `not_html`, not
  `body_too_large`. Only an otherwise eligible page that is larger than
  `--max-bytes` (declared or streamed) is an `error` (exit 4,
  `body_too_large`). The fetch gives up after `--timeout-ms`.
- **File mode** reads a local HTML file, also capped at `--max-bytes`. The page
  is served to core with `Content-Type: text/html; charset=utf-8` and **no**
  `Cache-Control`, so core bypasses it. A local file is not a public HTTP
  response until you say so. Repeated `--header` flags combine as HTTP
  headers do, so `--public --header "Cache-Control: no-store"` becomes
  `public, max-age=300, no-store` and core bypasses it
  (`cache_control_forbidden`). An explicit `Content-Type` header replaces the
  default `text/html; charset=utf-8`.

The page passes only when core makes a real rewrite that is strictly smaller,
every assertion holds and nothing needs review.

## Exit codes

| Code | Verdict   | Meaning |
|-----:|-----------|---------|
| 0 | `pass`    | Strictly smaller rewrite, all assertions hold, no review findings |
| 1 | `blocked` | Failed assertion, content loss, forbidden text, or a hard-block finding |
| 2 | `review`  | Smaller rewrite with no hard blocks, but a dependency or warning needs a person to look |
| 3 | `bypass`  | Core skipped or left the page unchanged: redirect, non-200, non-HTML, not public, `Set-Cookie`, query string, no `--public` in file mode, or output not smaller |
| 4 | `error`   | Network error, timeout, an otherwise eligible body over `--max-bytes`, I/O error, or a `--preview-out` file that already exists |
| 5 | `usage`   | Bad flags, missing target, unsupported scheme, or credentials in the URL |

## Options

| Option | Notes |
|---|---|
| `--file <path>` | Local HTML input. Can't be combined with a URL argument |
| `--public` | File mode only. Simulates `Cache-Control: public, max-age=300`. The report marks it `simulated: true` |
| `--header "Name: value"` | File mode only, repeatable. Adds a simulated response header (`simulated: true`). Repeated names combine (`a, b`), and they combine with `--public` too. `Content-Type` replaces the default |
| `--status <code>` | File mode only. Simulated status, `100..599`, default `200` |
| `--url <http(s)-url>` | File mode only. Virtual URL used for path and canonical resolution, never fetched. Default `https://example.invalid/check` |
| `--user-agent <ua>` | Reader User-Agent. Default `Claude-User/1.0` |
| `--timeout-ms <ms>` | URL fetch timeout, `100..60000`, default `10000` |
| `--max-bytes <n>` | Response cap. Default `core.DEFAULT_MAX_BYTES` (1 MiB) |
| `--expect-text <text>` | Visible text that must survive the rewrite |
| `--forbid-text <text>` | Text that must not appear after the rewrite |
| `--expect-link <href>` | Link that must survive |
| `--expect-canonical <href>` | Canonical URL that must survive |
| `--expect-form <spec>` | Form that must survive, `METHOD:/action` or `/action` |
| `--expect-tool <name>` | Declarative tool that must stay usable |
| `--verified-equivalent <name>` | You confirmed by hand that a plain HTML equivalent of this tool works. It is never assumed |
| `--json` | Machine-readable report on stdout |
| `--preview` | Rewritten HTML on stdout with the summary on stderr. Only for an eligible, smaller rewrite (see [Preview safety](#preview-safety)). Can't be combined with `--json` |
| `--preview-out <path>` | Writes the rewritten HTML to a new file. Refuses to overwrite unless you pass `--force`, writes nothing on bypass or error, and never opens a browser |
| `--force` | Lets `--preview-out` replace an existing file |

`--public`, `--header`, `--status` and `--url` are rejected in URL mode. A
live check never fakes `public`.

## File-mode simulation

```sh
marque check --file ./pricing.html                    # exit 3: no Cache-Control, tells you to add --public
marque check --file ./pricing.html --public           # labelled simulation of a public page
marque check --file ./pricing.html \
  --header "Cache-Control: public, max-age=300" --header "Set-Cookie: s=1"   # exit 3: Set-Cookie bypass
marque check --file ./pricing.html --public \
  --header "Cache-Control: no-store"                  # exit 3: combined to "public, max-age=300, no-store"
marque check --file ./pricing.html --public \
  --header "Content-Type: application/json"           # exit 3: not_html
```

A passing simulation means the fixture is fine. Run the same check against the
live URL before you enroll the path.

## Privacy

The human summary and `--json` report never include:

- the raw HTML body or excerpts of it
- the full URL. Only the target type (`url` or `file`) and the pathname appear,
  with no origin, query or credentials
- request or response headers, `Cookie`, `Authorization` or `Set-Cookie`
- raw upstream error text. Errors use stable codes such as `timeout`,
  `network_error` and `body_too_large`

Every printed string has control characters and ANSI escapes stripped.
Rewritten HTML appears only when you ask for it with `--preview` or
`--preview-out`.

## Report fields

`verdict`, `exitCode`, `mode`, `simulated`, `target { type, path }`,
`decision { outcome, reason, bytesBefore, bytesAfter, bytesSaved, percentSaved }`,
`assertions`, `findings`, `actions`, `removedAssets` (only after a rewrite), and
`nextAction`, a one-line next step. For `review` it names what to check for
each review finding on the page. For `pass` it covers this exact path only:
the checks verify markup, not live cache isolation or staging behavior.

`removedAssets` covers removed scripts, `<style>` blocks (`stylesCount`),
inline `style` attributes (`inlineStyleAttrsCount`), stylesheet links and
preload links. The human `removed` line shows the `<style>` count as
`style blocks`. It adds `style attributes` when any were removed. Inline
`style` attributes appear only as a count, and their values are never printed.

`decision` is core's own `onDecision` snapshot (`source: "core"`), passed
through unchanged. `reason` is core's snake_case code, for example
`cache_control_not_public`, `response_set_cookie`, `html_shell`,
`streamed_suspense` or `no_change`. The CLI adds only `bytesSaved` and
`percentSaved`. It overrides the reason with `not_smaller` when a rewrite does
not shrink the page.

## Runnable examples

These use the Linden Vale fixture pages in `examples/agent-discovery/`. Run
them from the repository root. Each command renders a page to a temporary file
and checks it in file mode, with a labelled `--public` simulation and a virtual
`--url`. Nothing is fetched. (The fixture's live server sends
`Cache-Control: no-store`, so a URL-mode check against it would correctly
return `bypass`.)

```sh
LV="${TMPDIR:-/tmp}/marque-lv"; mkdir -p "$LV"
node -e 'import("./examples/agent-discovery/pages.mjs").then(m => {
  const fs = require("fs"), d = process.argv[1], agent = { agentHead: true, origin: "http://127.0.0.1:8080" };
  fs.writeFileSync(d + "/home.html", m.renderHome({ planFitLink: true }));
  fs.writeFileSync(d + "/home-agent.html", m.renderHome({ planFitLink: true, ...agent }));
  fs.writeFileSync(d + "/plan-fit.html", m.renderPlanFitForm({ planFitLink: true, ...agent }));
})' "$LV"
```

**Pass (exit 0).** Checks the price, the guest sign-in restriction, the source
link and the quote path:

```sh
node cli/check.mjs check --file "$LV/home.html" --public --url http://127.0.0.1:8080/ \
  --expect-text '$48 / employee / month' \
  --expect-text 'directly invited guests can still sign in by email' \
  --expect-link /docs/identity-and-guests \
  --expect-link /plan-fit
# marque check: PASS (exit 0) ... assertions 4/4 passed
```

**Review (exit 2).** With the agent `<head>` tags, the rewrite removes
`/assets/tools.js`. That script looks like it registers an in-page tool, so the
result is `review` (`js_action_registration_hint`) and a person has to decide:

```sh
node cli/check.mjs check --file "$LV/home-agent.html" --public --url http://127.0.0.1:8080/
# marque check: REVIEW (exit 2)
#     removed scripts: script[src=/assets/tools.js]
```

**Blocked (exit 1).** The page requires the JS-only `check_compatibility`
action, and that action doesn't survive script removal:

```sh
node cli/check.mjs check --file "$LV/plan-fit.html" --public --url http://127.0.0.1:8080/plan-fit \
  --expect-tool check_compatibility
# marque check: BLOCKED (exit 1) ... [block] missing_required_tool
```

If you have confirmed by hand that the plain form works as the equivalent, say
so explicitly. The tool assertion then passes, and the removed-script finding
still asks for review:

```sh
node cli/check.mjs check --file "$LV/plan-fit.html" --public --url http://127.0.0.1:8080/plan-fit \
  --expect-form GET:/plan-fit/result \
  --expect-tool check_compatibility --verified-equivalent check_compatibility
# marque check: REVIEW (exit 2) ... expect-tool "check_compatibility" - verified_plain_html_equivalent
```

A file-mode pass covers only the fixture. Run `marque check <live-url>` with the
same assertions before you enroll the path.

## Findings worth knowing

- `review` / `unparsed_inline_hiding_css`: an inline `<style>` hiding rule
  with a compound, conditional or at-rule selector could not be evaluated.
  The page is not passed silently because hidden text may become visible once
  styles are removed.
- `blocked` with assertion reason `tool_form_inert_action`: a form whose
  action is `javascript:` (or `data:`, `mailto:` or an invalid URL) cannot
  submit without scripts, so it never counts as a usable form or declarative
  tool. `form_inert_action` / `tool_form_inert_action` is an assertion
  `reason`, not a finding code. `--expect-tool` on such a `<form toolname>`
  fails with `tool_form_inert_action`, and the `missing_required_tool` block
  finding comes with it.

## What structural assertions prove

`--expect-form`, `--expect-link`, `--expect-canonical` and
`--verified-equivalent` check only that the markup survives in the rewritten
HTML: a form with that method and action, an anchor with that href, a canonical
link. They do **not** submit the form, follow the link or call the API. They do
not prove the server returns a correct live result. `--verified-equivalent`
records your own manual check and is never inferred.

## Preview safety

- `--preview` and `--preview-out` output bytes only for a real, strictly
  smaller rewrite that was analyzed (`pass`, `review` or `blocked`). On
  `bypass`, which includes private, `Set-Cookie`, non-200, non-HTML and
  not-smaller responses, or on `error`, no HTML is printed or written.
- `--preview-out` never overwrites an existing file unless you pass `--force`.
  It checks before doing any work and creates the file exclusively (`wx`).
- Nothing is opened in a browser, rendered or executed. The HTML is written
  as text and nothing more.

## marque report

Summarizes recorded `marque.response.v1` events, one JSON object per line, from
one local file or stdin: how often each assistant got the compact page.

```sh
marque report [file] [--json] [--environment production|test|all]

# try it offline from a checkout
node integration/analytics-demo.mjs --jsonl | node cli/check.mjs report
```

`--json` prints the full report as JSON. `--environment` defaults to
`production`.

| Exit code | Meaning |
|-----:|---------|
| 0 | Report printed, even if some lines were invalid |
| 4 | Input missing, unreadable or not a regular file |
| 5 | Bad arguments |

For recording events, what the numbers mean, limits and privacy, see the
[analytics guide](../analytics/README.md).
