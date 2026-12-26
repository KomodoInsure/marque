# marque check

Operator CLI that runs one public page through Marque's core optimizer
(`core.optimize`, the same code every adapter runs) and checks whether that
exact path is ready to enroll. It covers markup and policy only, so verify live
cache and staging behavior separately. It never rewrites HTML itself, never publishes,
never writes to Git, and needs nothing beyond Node 22+.

The same binary also has [`marque audit`](#marque-audit), which checks many pages
and lists the paths to enroll, [`marque report`](#marque-report), which summarizes
the analytics events a deployed adapter records,
[`marque measure`](#marque-measure), which measures what a live page serves,
[`marque rehearse`](#marque-rehearse), which tests a task against a local site,
and [`marque evaluate`](#marque-evaluate), which compares answers and site events
across page formats.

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
| `--markdown` | Checks what a reader that asks for Markdown would get (see [Markdown](#markdown)) |
| `--accept <value>` | File mode only. Simulates the client's `Accept` header, in place of the one `--markdown` implies. Never sent anywhere, and never echoed in the report (see [Other agents](#other-agents)) |
| `--actions <file>` | JSON array of your site's configured actions. Adds those for this path, checks that they arrive and says [how early](#how-early-an-action-is-complete) (see [Configured actions](#configured-actions)) |
| `--contracts <file>` | Require [facts in context](#content-contracts) and forbid specific claims on this exact path. File mode also needs `--url` |
| `--markdown-by-accept` | Turns on core's `markdownByAccept`. Needs `--markdown` to serve Markdown to a client that is not a named reader (see [Other agents](#other-agents)) |
| `--expect-text <text>` | Text that must survive the rewrite. Matches any substring of the visible text after the rewrite, with whitespace normalized |
| `--forbid-text <text>` | Text that must not appear after the rewrite. Matches any substring of the visible text, with whitespace normalized. Best for unambiguous retired copy, because a short value can match inside another number or phrase |
| `--expect-link <href>` | Link that must survive |
| `--expect-canonical <href>` | Canonical URL that must survive |
| `--expect-form <spec>` | Form that must survive, `METHOD:/action` or `/action` |
| `--expect-tool <name>` | Declarative tool that must stay usable |
| `--expect-action <spec>` | `GET` form a reader can submit without JavaScript, with its fields and options unchanged, either the page's own or a configured action: `GET:/action`, `/action` or a tool name (see [Actions](#actions)) |
| `--verified-equivalent <name>` | You confirmed by hand that a plain HTML equivalent of this tool works. It is never assumed |
| `--json` | Machine-readable report on stdout |
| `--verbose` | Adds the recorded safe headers, removed script and stylesheet labels, exact assertion reasons, and each finding with its code. Doesn't change `--json` or the exit code |
| `--preview` | Rewritten page on stdout with the summary on stderr. Only for an eligible, smaller rewrite (see [Preview safety](#preview-safety)). Can't be combined with `--json` |
| `--preview-out <path>` | Writes the rewritten page to a new file. Refuses to overwrite unless you pass `--force`, writes nothing on bypass or error, and never opens a browser |
| `--force` | Lets `--preview-out` replace an existing file |

`--public`, `--header`, `--status`, `--url` and `--accept` are rejected in URL mode. A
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

## Content contracts

Keep the claims readers need in a UTF-8 JSON file such as `contracts.json`.
For a page that says "Team costs $49/month" and "Prices exclude tax", use

```json
[
  {
    "path": "/pricing",
    "facts": [
      { "context": "Team costs", "text": "$49/month" },
      { "text": "Prices exclude tax" }
    ],
    "forbidden": ["No tax applies"]
  }
]
```

```sh
marque check https://example.com/pricing --contracts contracts.json --markdown
marque check --file ./pricing.html --public --url https://example.com/pricing --contracts contracts.json
marque audit --dir ./dist --public --contracts contracts.json --markdown --json
```

Each fact requires a literal, case-sensitive phrase in visible text. Markup
between words is fine. Whitespace collapses, and matches stop at word and
numeric boundaries, so `$49` cannot pass for `$499` or `$49.95`. Optional
`context` must immediately precede the fact in the same HTML block or Markdown
line. Use a space, colon, en dash or em dash between them. Include intervening
words such as "costs" in the rule. Separate paragraphs, list items and table
cells never supply each other's context. Required facts treat text crossed
out with `<del>`, `<s>`, `<strike>` or Markdown strikethrough as a space.
A forbidden phrase blocks the page anywhere in visible text, even across
blocks. The check looks for it both with and without crossed-out text.
Use complete claims, including negations, units and conditions. These tests
cannot infer a claim's meaning, check the truth of the source, or recover
facts loaded by JavaScript.

The check covers the HTML a reader receives and, with `--markdown`, the
Markdown when served. It uses the same single fetch. A failed rule blocks
enrollment (exit 1). `--json` and the summary identify the format and the
zero-based positions in the file, e.g. `markdown [0].facts[1]`. They omit
the contract text. An HTML fallback still needs review. A bypass evaluates
no rules. Use [action assertions](#actions) alongside the contract to test
that a reader can still use a form. The checks run in the CLI and do not
change what a deployed adapter serves.

The file can contain 1–200 unique exact URL paths (up to 1,024 characters
each, no wildcards, query or fragment), with 1–32 rules per path across
`facts` and `forbidden`. Each phrase is 1–256 characters without controls.
The file must fit in 64 KiB. Invalid files and a missing path in `check`
stop the command before fetching anything (exit 4).

## Markdown

```sh
marque check https://www.example.com/pricing --markdown --expect-text "Pro plan"
marque check --file ./pricing.html --public --markdown --preview-out ./pricing.md
```

With `--markdown`, the check asks core for the page as a reader sending
`Accept: text/markdown` would, with core's `markdown` option on. The conversion
runs locally: URL mode still sends the same single `GET` with only a
`User-Agent`. It doesn't show that your adapter has the `markdown` option on. To
see what a live page serves, use [`marque measure`](#marque-measure).

- **Sizes.** The report shows the Markdown and the compact HTML, each compared
  with the original page.
- **Text, links and canonical.** `--expect-text`, `--forbid-text`,
  `--expect-link` and `--expect-canonical` check the Markdown itself. Text
  matches what a reader sees, without Markdown syntax, link destinations or the
  `Source:` and `Canonical:` lines at the top. A title taken from `<title>`
  counts as text.
- **Forms and tools.** The Markdown keeps visible button and label text and the copy
  around a form, and lists each form a reader can safely submit with `GET` in an
  `## Actions` section. It leaves out every other form, such as `POST` and
  script-only ones. A notice names each visible form left out and points back
  to the original HTML. Supply a public `--url` in file mode for a clickable link.
  The default report shows the omitted count. The finding `markdown_omits_forms`
  explains why under `--verbose`.
  `--expect-form` and `--expect-tool` still check the compact HTML, which a named
  reader can also get, so use `--expect-action` to check that the Markdown offers
  an action. For any other client, form and tool checks
  [follow the Markdown](#forms-and-tools-for-markdown-only-clients).
- **Findings.** The usual findings, such as revealed CSS-hidden text and counter
  placeholders, come from the compact HTML, which the Markdown is made from.
- **Fallback.** Core normally serves Markdown only when the page converts safely
  and the result is smaller than the compact HTML, or than the original page when
  the HTML had nothing to remove. Otherwise a named reader gets compact HTML if there
  is any, the assertions check that HTML, and `markdown_fallback_to_html` keeps the
  result from passing: it is `review` (exit 2) unless something blocks it. The one
  exception to the size rule is for
  [configured actions that the HTML can't carry](#when-only-the-markdown-has-an-action).

`--preview` and `--preview-out` output whatever the reader would get: the
Markdown, or the compact HTML after a fallback.

`--json` adds `decision.format` (`markdown`, `html`, or `null` without a rewrite)
and a `markdown` object: `requested`, `served`, `fallbackReason`,
`htmlBytesAfter`, `htmlBytesSaved`, `htmlPercentSaved`, `bytesAfter`,
`bytesSaved` and `percentSaved`. The last three are `null` unless Markdown is
served. `fallbackReason` is a code such as `not_smaller`, `too_deep` or
`ambiguous_price_superscript`, or the bypass or error reason when nothing was rewritten.
Without `--markdown`, neither field appears.

## Actions

```sh
marque check https://www.example.com/plan-fit --markdown --expect-action GET:/plan-fit/result
```

`--expect-action` finds the form in the original page and requires that a reader
can submit it without JavaScript. It then compares the original with the compact
HTML, and with `--markdown` also the compact HTML with the served Markdown. The
tool name, method, endpoint, field names, required and repeated flags, allowed
option values, fixed hidden values and query template must all match. If several forms share an
endpoint, each one a reader can submit must survive.

Any difference blocks the check (exit 1) with a `reason`:

- `action_not_found` or `action_method_mismatch`: the original page has no such
  form.
- `action_` and a code from core: the form is there, but a reader can't submit it
  safely. Examples are `action_unsupported_method` (`POST`),
  `action_missing_native_submit` or `action_missing_action` (script-only),
  `action_unnamed_controls` (no field has a name), `action_sensitive_input`,
  `action_cross_origin_action`, `action_form_hidden` and
  `action_form_visibility_unclear` (CSS might hide it).
- `html_` or `markdown_` and what changed on the way to that format:
  `action_missing`, `endpoint_changed`, `field_dropped`, `field_added`,
  `required_changed`, `repeated_changed`, `values_changed`,
  `toolname_changed` or `template_changed`.

When Markdown falls back to compact HTML, only the HTML is compared. The check
never submits the form.

### Forms that need JavaScript

Page builders often ship a form that only a script can submit: no `action`, no
`method`, and checkboxes or selects without a `name`. A reader can see it, but
nothing it picks would ever be sent. The check reports each visible form whose
fields all lack a name as `review` / `js_only_form`:

- When every visible form needs JavaScript, the summary says
  `1 form (not submittable without JS)`. When only some do, it counts them all
  together: `2 forms (1 requires JavaScript)`. The others aren't necessarily `GET`
  forms. The finding lists what is missing.
- In `--json`, the form in `actions.forms` has `"usable": false` and `issues`, with
  any of `missing_action`, `inert_action`, `missing_method`, `unnamed_controls`,
  `controls_disabled`, `submit_hidden` and `missing_native_submit`. Any other form
  a reader can't submit has them too, but without the finding.
- `--expect-form` and `--expect-action` fail for it, with a reason such as
  `form_missing_action` or `action_unnamed_controls`.

To fix it, give the form an `action`, field names and a working submit button. If
you can't change the page, describe a `GET` endpoint as a configured action. The
finding stays, because the form itself still doesn't work.

## Configured actions

`--actions <file>` checks a page together with the
[actions you configure](../README.md#optional-configured-actions) for your site.
Use the same file as your adapter.

```json
[
  {
    "path": "/products",
    "title": "Check availability",
    "endpoint": "/api/availability",
    "fields": [
      {
        "name": "sku",
        "label": "Product",
        "type": "select",
        "required": true,
        "options": [
          { "value": "desk", "label": "Desk" },
          { "value": "chair", "label": "Chair" }
        ]
      },
      {
        "name": "store",
        "label": "Store",
        "type": "select",
        "required": true,
        "options": [
          { "value": "north", "label": "North" },
          { "value": "south", "label": "South" }
        ]
      }
    ]
  }
]
```

```sh
# a live page
marque check https://www.example.com/products --actions actions.json

# a saved copy, as compact HTML
marque check --file page.html --public --url https://www.example.com/products \
  --actions actions.json --expect-action GET:/api/availability

# the same copy, in Markdown
marque check --file page.html --public --url https://www.example.com/products \
  --actions actions.json --markdown --expect-action GET:/api/availability
```

**The file covers the whole site.** Only entries whose `path` is exactly the page's
path are added, so `/products/` doesn't match `/products`. If none match,
the check runs as usual and adds the info finding `configured_actions_no_match`.

**Every entry is checked before anything is requested**, also those for other pages.
One bad entry refuses the file: exit 4 with `invalid_actions_config`. The message
gives the entry's position and the rule, never a value from your file. The
[field rules and limits](../integration/ADAPTER_ROUTES.md#configured-actions-actions)
are the ones every adapter uses. An endpoint can't be the checked page or a page
that has actions itself. The check doesn't know your other enrolled paths, so an
endpoint on one of those is refused only when you build or deploy.

**With `--file`, also pass the page's real `--url`.** Actions belong to a site, so
without it, or with a `.invalid` host, the check is a usage error (exit 5). The
address must be `https:`, or `http:` on a loopback host such as `127.0.0.1`.

**A live page may not send HTML to a reader.** URL mode sends one `GET` that sets
only a `User-Agent`, without `Accept: text/html` or `Accept: text/markdown`, and
reports the status and `Content-Type` it gets as they are. Some hosts or site
builders may already answer a reader's `User-Agent` with `text/markdown` or a
response that isn't public. Then `marque check <url>` is a bypass (exit 3), with `not_html` or
the reason for that status or cache header, and your actions aren't tried.

To test the actions on that page without changing the live site, save its HTML
(request it with `Accept: text/html`) and check the file:

```sh
marque check --file page.html --public --url https://www.example.com/products \
  --actions actions.json --expect-action GET:/api/availability
```

Add `--markdown` to check the Markdown too. This shows what Marque's core does with
the saved HTML, not what the live page serves.

### What is checked

- Each action for this page must be in the compact HTML as a visible form, with
  exactly the configured endpoint, fields and values. For an added form,
  `html_instruction_mismatch` means its visible instructions are missing or
  disagree with the controls. With `--markdown`, the served
  Markdown must list it too. Otherwise the result is `blocked`, with the finding
  `configured_action_not_delivered` or `configured_action_not_in_markdown`. You
  don't need `--expect-action` for this. Attributes that claim a form came from
  Marque count for nothing, and neither does a form of the page's own that its CSS
  hides or may hide.
- An action that [only the Markdown has](#when-only-the-markdown-has-an-action) is
  not blocked, but a named reader's check still needs review.
- `--expect-action` accepts the page's own form or a configured action. If both have
  the endpoint you name, both must arrive. When Markdown is served, a configured
  action only has to be in the Markdown.
- The check never calls an action's endpoint. In URL mode it sends one `GET`, to the
  page. Test the endpoint yourself.

`configuredActions` in `--json` has `total`, `matched`, `deliveredHtml`,
`deliveredMarkdown` (`null` when Markdown wasn't served) and `entries`. Each entry
has a `status` (`delivered`, `markdown_only`, `not_delivered`, `not_matched`,
`not_evaluated` or `refused`) and a `reason`. `markdown_only` means that a named
reader gets the action in Markdown but not in HTML, and `reason` says why.

### When only the Markdown has an action

Sometimes the compact HTML can't carry an action, for example because of
`over_budget`, `no_change` or `unsafe_document_structure`
([what these mean](#when-an-action-is-left-out)). Core then still serves a named
reader Markdown with the action, as long as it is smaller than the **original** page,
even if it is larger than the compact HTML without the action. The reverse never
happens: Markdown without the actions never replaces compact HTML that has them.

With `--markdown`, `--expect-action` then checks the served Markdown. For a configured
action it passes with `configured_action_contract_kept_in_markdown`, and blocks (exit 1)
if the Markdown omits or changes the action. The rest depends on the client:

| Client | When the Markdown keeps the action | In `--json` |
| --- | --- | --- |
| Named reader | `review` (exit 2) with `configured_action_html_unavailable`, because the same reader gets HTML without the action when it doesn't send `Accept: text/markdown` | `status` is `markdown_only`, and `reason` is why the HTML lacks it |
| [Markdown-only client](#other-agents) (`--markdown --markdown-by-accept` and another `User-Agent`) | Can `pass` (exit 0). It never gets compact HTML, so neither `configured_action_html_unavailable` nor `configured_action_not_delivered` appears | `status` is `delivered`, and `reason` is `null` |

For both, `deliveredHtml` and `deliveredMarkdown` count what each format really has, so
one such action gives `0` and `1`. Any other finding or failed assertion still counts
toward the result.

### When an action is left out

These reasons say why the compact HTML lacks an action. The Markdown may
[still have it](#when-only-the-markdown-has-an-action).

| `reason` | What happened |
| --- | --- |
| `over_budget` | With the actions, the compact HTML would not be smaller than the original, or would pass `--max-bytes`. The HTML is served without them. Shorten the actions or remove them |
| `no_change` | There is nothing to remove from the page's HTML, so it stays as it is |
| `duplicate_native_action` | A form on the page already uses the endpoint, and it differs from your action |
| `unsafe_document_base` | The page's `<base href>` would lead the action elsewhere |
| `unsafe_document_structure` | There is no safe place for it in the page's markup |

`--preview` and `--preview-out` show exactly what a reader would get. When Markdown
falls back, that is the compact HTML. If a configured action is missing from it, the
check is `blocked` with `configured_action_not_delivered`. When the original page is
kept, there is no preview.

Some clients keep only prose. Marque also writes the GET path, field names,
allowed values and defaults in an ordinary paragraph outside each added form.
Review that paragraph in `--preview`. The byte counts below measure the form
or Markdown entry before a client's own conversion.

### How early an action is complete

Some readers cut a long page short. When the check has a configured action for the
page, or an `--expect-action`, the report says how many of them are complete in the
first 4, 8 and 16 KiB (4,096, 8,192 and 16,384 bytes) of the page that is served:

```text
Action availability (served HTML, 25,816 bytes)
  First 4 KiB    1 of 2 complete
  First 8 KiB    1 of 2 complete
  First 16 KiB   2 of 2 complete
  Entry 1        /api/delivery: complete at byte 9,120
```

- The bytes are decoded UTF-8, after any `Content-Encoding`, of what this client
  gets: the Markdown, or the compact HTML when Markdown falls back or isn't asked for.
- A complete action includes every field and option. In HTML the check counts through
  `</form>` and any later `<base>` tag that changes the endpoint. In Markdown it counts
  through the last character of the entry. The first complete copy counts.
- By default only actions that come after 4 KiB are listed. `--verbose` lists all.
- It changes neither the result nor the exit code, and sends no request. It says where
  the action is, not that a reader stops there, sees it or uses it.

In `--json`, `actionAvailability` has `format`, `servedBytes`, `total`,
`completeWithin` (a count for each size) and `actions`. Each of those has a `source`
(`configured` or `expect-action`), its `index` in the file or among the
`--expect-action` options, `target`, `status`, `completeAtBytes`, `within` and
`reason`:

| `status` | Meaning | `within` |
| --- | --- | --- |
| `complete` | The page has it, complete at `completeAtBytes` | `true` or `false` for each size |
| `unavailable` | The page lacks it or has it changed, and `reason` says why | `false` |
| `not_located` | The page has it, but where it is complete is not known, for example when a control outside the `<form>` belongs to it. It is not counted | `null` |

An `--expect-action` that stands only for configured actions has no row of its own. One
that stands for several forms is complete when all of them are. `actionAvailability` is
`null` when no rewritten page is served, and left out when there is no action to look for.

### Roll back

Leave out `--actions`, or use a file with `[]`, and the check is what it was before.
On your host, remove the setting and redeploy, as your adapter's guide describes.
Your page, its scripts and what browsers get were never changed.

## Other agents

Two flags show what a client other than the three named readers would get. Try
them on a local file:

```sh
marque check --file ./pricing.html --public --user-agent "MyAgent/1.0" \
  --accept "text/markdown" --markdown --markdown-by-accept
```

- **`--accept`** sets the `Accept` header of the simulated request, in place of the
  `text/markdown` that `--markdown` implies. It works in file mode only.
- **`--markdown-by-accept`** turns on the same option as `markdownByAccept: true`
  on an adapter. Without `--markdown`, it serves no Markdown.

URL mode still sends its single `GET` with only a `User-Agent`. Neither flag
shows how your adapter is configured.

A client that is not a named reader gets Markdown or the original page, never
compact HTML. Browser page loads, interactive agents and the crawlers Marque lists
get the original.

### What the local request leaves out

The request that core checks has a `User-Agent` and at most one other header,
`Accept`: the value of `--accept`, or the `text/markdown` that `--markdown`
implies. The check **never simulates browser navigation or signature headers**:
`Sec-Fetch-*`, `Upgrade-Insecure-Requests`, `Sec-Purpose`, `Purpose` or
`Signature-*`. That limits what a result means:

- **A browser-like `User-Agent` is not rejected on its own.** Real agent clients
  such as OpenCode and OpenClaw send one with `Accept: text/markdown`. With
  `--markdown --markdown-by-accept`, a browser's `User-Agent` therefore checks an
  anonymous Markdown request that isn't a navigation. It doesn't show what a
  person's browser gets. A real page load sends navigation headers, and core
  gives it the original.
- **Only listed crawlers are excluded by name.** Core knows the
  [search and training crawlers](../integration/ADAPTER_ROUTES.md#listed-crawlers)
  in `AGENT_FAMILIES`. Any other crawler's `User-Agent` is treated as an unknown
  client, here and on a live site, and can get Markdown.

### Forms and tools for Markdown-only clients

When `deliveryMode` is `markdown_only`, the client never gets compact HTML, so a
form or tool that survives only there doesn't count. Once Markdown is served:

- **`--expect-action`** works as it does for a reader. It passes when the
  [Markdown lists the action](#actions) with its contract unchanged, so use it to
  check a `GET` form for these clients.
- **`--expect-form`** always fails with `form_not_in_markdown`, even for a form that
  the Markdown lists as an action.
- **`--expect-tool`** fails with `tool_not_in_markdown`. It passes only with
  `--verified-equivalent <name>` and an `--expect-link` that passes in the
  Markdown. A form in the compact HTML or an action in the Markdown is not enough,
  and without a passing link the reason is `equivalent_not_present`.
- **`markdown_omits_forms`** appears whenever the page has a visible form, because
  the Markdown never has one. If some forms aren't listed as actions either, it also
  says how many and why.

Each failed assertion makes the result `blocked` (exit 1). If the client gets the original
page instead, the result is `bypass` (exit 3) and no assertion is evaluated.

### The `agent` report

With either flag, `--json` adds an `agent` object. Every value comes from a fixed
list or is `true`, `false` or `null`, so it never repeats a header's value:

| Field | Value |
|---|---|
| `family` | A known agent name such as `Claude-User`, or `null` |
| `kind` | `reader`, `fetcher`, `browser`, `search`, `training` or `unknown` |
| `verification` | `claimed` or `unknown` here, because the CLI has only headers to go on |
| `prefersMarkdown` | Whether `Accept` strictly prefers `text/markdown` |
| `deliveryMode` | `reader` (compact HTML or Markdown), `markdown_only` (Markdown or the original) or `none` (the original) |
| `allowCompactHtml`, `allowMarkdown` | What core may serve this client |
| `deliveryReason` | Why the request alone rules out a rewrite, or `null` |
| `simulatedRequestHeaders` | Names of the headers on the local request: `user-agent`, and `accept` if it has one |
| `acceptSource` | `explicit` (from `--accept`), `implied_markdown` (from `--markdown`) or `none` |
| `browserSignalsSimulated` | Always `false`: navigation and signature headers are never simulated |

These reasons in `decision.reason` (exit 3) mean the client gets the original page:

| Reason | Meaning |
|---|---|
| `markdown_not_preferred` | `Accept` doesn't strictly prefer Markdown |
| `interactive_agent` | An agent that drives a browser, such as `Claude-Agent` |
| `crawler_not_eligible` | A listed search or training crawler |
| `navigation_request` | The headers look like a browser loading a page. `marque check` never reports it, because it never simulates them |
| `signed_browser_hint` | Signature headers that don't name a known fetcher. `marque check` never reports it either |
| `ambiguous_agent` | The identity headers are malformed or contradict each other |
| `markdown_unavailable` | The page can't be converted, and this client may not have compact HTML |

Every reason from `interactive_agent` to `ambiguous_agent` can also stop a named
reader, with or without these flags. That happens when its headers look like a
page navigation, carry a signature, also name another kind of agent, or are
malformed. In a local check, only the `User-Agent` can cause it.

## Privacy

The human summary and `--json` report never include:

- the raw HTML or Markdown body, or excerpts of it
- the full URL. Only the target type (`url` or `file`) and the pathname appear,
  with no origin, query or credentials. In the pathname, a token-like segment and
  the scheme and host of an embedded URL are shown as `:redacted`
- the values of request headers, or of sensitive headers (`Cookie`,
  `Authorization`, `Proxy-Authorization`, `Set-Cookie`). A `Set-Cookie`
  response header is reported only as `present`
- raw upstream error text. Errors use stable codes such as `timeout`,
  `network_error` and `body_too_large`

They do include public response metadata for diagnostics: the HTTP status and
an allowlist of non-sensitive headers, such as `Content-Type`,
`Cache-Control`, `Vary`, `Content-Encoding` and `Content-Length`. Values are
normalized, and anything unrecognized shows as `other` or `malformed`. The
same view of the local simulated rewrite is included too.

Every printed string has control characters and ANSI escapes stripped.
The rewritten page appears only when you ask for it with `--preview` or
`--preview-out`.

## Questions for the publisher

A passing page can still leave an assistant guessing. For example, a page
may list a base price and a mandatory fee without letting the buyer see the
total before placing an order. `marque check` asks about likely gaps in the
page's English text, including total price, required charges, safe retries,
unconfirmed answers, price ranges, testable features and links to exceptions.
It also calls out conditions in sidebars, prices under multiple rows of
table headings, prices in hidden templates and claims in page descriptions
or structured data. Some clients flatten tables or discard all but the main
text. Put the amount, billing period and caveats together where possible.

Treat these as prompts for review. They do not affect the verdict, exit code
or enrollment recommendations. A question can miss context on another page.
The absence of a question cannot establish that an order is safe. Test the
actual path with [`marque rehearse`](REHEARSE.md).

## Report fields

The default summary shows what you need to decide: status, cache headers, bytes
saved, failed assertions and what needs review, in plain language. `--verbose`
adds the recorded safe headers, asset labels and finding codes. `--json` always has every field:

`verdict`, `exitCode`, `mode`, `simulated`, `target { type, path }`,
`status`, `responseHeaders`, `optimizedHeaders`,
`decision { outcome, reason, bytesBefore, bytesAfter, bytesSaved, percentSaved }`,
`assertions`, `findings`, `actions`, `questions` (only when a review question arises,
each with `code` and `question`), `removedAssets` (only after a rewrite),
`configuredActions` (only with [`--actions`](#configured-actions)),
`actionAvailability` (only with an [action to look for](#how-early-an-action-is-complete)), and
`nextAction`, a one-line next step. For `review` it names what to check for
each review finding on the page. For `pass` it covers this exact path only:
the checks cover markup. Verify live cache isolation and staging behavior separately.

`decision.reason` remains the first reason for a bypass. If several response
checks fail, `decision.blockers` lists all matching codes, including that first
one. For example, a page may both set a cookie and lack public caching.
The CLI does not read a skipped body to find more issues. With Markdown served,
`decision.omittedForms` is present only when at least one visible form was left out.

`status` and `responseHeaders` describe the response Marque checked. In file
mode they are simulated. Both are `null` when no response arrived.

`optimizedHeaders` holds the headers of the local simulated rewrite, or `null`
when there is no rewrite. Nothing is deployed, and your live site doesn't send
them. `--verbose` prints them under `Local rewrite headers (simulated preview,
not deployed)`.

`Content-Length` is the size the server declared for the encoded response, for
example after Brotli. `HTML bytes` (`bytesBefore` and `bytesAfter`) counts
decoded HTML, so the two numbers aren't comparable.

`removedAssets` covers removed scripts, `<style>` blocks (`stylesCount`),
inline `style` attributes (`inlineStyleAttrsCount`), stylesheet links and
preload links. The human `Removed` line shows the `<style>` count as
`style blocks` and leaves out anything with a zero count. Inline `style`
attributes appear only as a count, and their values are never printed.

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
# marque check: PASS (exit 0)  /
# ...
# Assertions (4/4 passed)
```

**Review (exit 2).** With the agent `<head>` tags, the rewrite removes
`/assets/tools.js`. That script looks like it registers an in-page tool, so the
result is `review` (`js_action_registration_hint`) and a person has to decide:

```sh
node cli/check.mjs check --file "$LV/home-agent.html" --public --url http://127.0.0.1:8080/
# marque check: REVIEW (exit 2)  /
# ...
# Needs review
#   - Removed scripts appear to register in-page tools, so confirm a plain HTML
#     form or link works.
```

Add `--verbose` to see the finding code and the script's label,
`script[src=/assets/tools.js]`.

**Blocked (exit 1).** The page requires the JS-only `check_compatibility`
action, and that action doesn't survive script removal:

```sh
node cli/check.mjs check --file "$LV/plan-fit.html" --public --url http://127.0.0.1:8080/plan-fit \
  --expect-tool check_compatibility
# marque check: BLOCKED (exit 1)  /plan-fit
# ...
# Assertions (0/1 passed, 1 failed)
#   FAIL  expect-tool "check_compatibility" (tool not in transformed HTML)
```

If you have confirmed by hand that the plain form works as the equivalent, say
so explicitly. The tool assertion then passes, and the removed-script finding
still asks for review:

```sh
node cli/check.mjs check --file "$LV/plan-fit.html" --public --url http://127.0.0.1:8080/plan-fit \
  --expect-form GET:/plan-fit/result \
  --expect-tool check_compatibility --verified-equivalent check_compatibility
# marque check: REVIEW (exit 2)  /plan-fit
# ...
# Assertions (2/2 passed)
#   ok    expect-form "GET:/plan-fit/result"
#   ok    expect-tool "check_compatibility" (verified plain HTML equivalent)
```

A file-mode pass covers only the fixture. Run `marque check <live-url>` with the
same assertions before you enroll the path.

## Findings worth knowing

The default summary describes findings in plain language and leaves out the
general CSS warning when a more specific one covers it. Every finding and its code appear in
`--verbose` and `--json`.

- `review` / `responsive_duplicate_content`: the same headings appear more than
  once, or the same blocks of text do when no headings repeat. The page probably
  ships separate desktop, tablet and mobile copies and hides the extras with
  CSS. Marque strips stylesheets and scripts from the compact page, so a reader
  may see every copy. Marque doesn't evaluate layout CSS, and the copies can
  differ, so it never guesses which one to keep or deletes any. Fix it at the
  source: put one copy of each section's content in the HTML, and use CSS to
  style that copy into a different layout for each screen size.
- `review` / `possible_counter_placeholder`: the server HTML holds a zero such
  as `0K` where a script probably animates up to the real number. Marque strips
  that script from the compact page, so a reader may see the initial zero.
  Marque can't know the real number and never fills in or removes a counter.
  Fix it at the source: put the final count in the initial HTML, and animate it
  visually in the browser if you want to.

  Don't guard a counter with `--forbid-text`. It matches substrings, so
  `--forbid-text "0K customers and counting"` also fails on the correct
  `20K customers and counting`. Check for `possible_counter_placeholder` in
  `--json` or `--verbose` instead, or require the verified final figure with a
  stable label first, such as `--expect-text "Customers served: 20K"`.
  `--expect-text` matches substrings too, so with the number first,
  `"20K customers"` would also match `120K customers`. Keep `--forbid-text` for
  unambiguous retired copy.
- `review` / `unparsed_inline_hiding_css`: an inline `<style>` hiding rule
  with a compound, conditional or at-rule selector could not be evaluated.
  The page is not passed silently because hidden text may become visible once
  styles are removed. Rules that can't hide any of the page's text are not
  reported: those for print, for a pseudo-element such as `::before` or a
  scrollbar, and those for an element whose classes, ids and attributes appear
  nowhere on the page. Simple rules (`.x`, `#x`, `p.x`, `p#x`) are evaluated:
  `!important`, then specificity, then order decide which one applies, so a tab
  hidden by `.pane` counts as shown if a later `.active` sets `display: block`.
  A rule that sets `display` to `var()` or an unknown value never shows anything.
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

Targets you pass resolve against the page's own URL. Links, the canonical and
form actions on the page resolve against its first `<base href>`, as in a
browser: on a page with `<base href="/en/">`, `<a href="terms">` passes
`--expect-link /en/terms`. If the base has a character reference Marque does not
know, only absolute URLs on the page can match.

## Preview safety

- `--preview` and `--preview-out` output bytes only for a real, strictly
  smaller rewrite that was analyzed (`pass`, `review` or `blocked`). On
  `bypass`, which includes private, `Set-Cookie`, non-200, non-HTML and
  not-smaller responses, or on `error`, no page is printed or written.
- `--preview-out` never overwrites an existing file unless you pass `--force`.
  It checks before doing any work and creates the file exclusively (`wx`).
- Nothing is opened in a browser, rendered or executed. The page is written
  as text and nothing more.

## marque audit

Runs `marque check` on many pages, ranks them by the bytes they save, and lists the
exact paths that passed.

```sh
marque audit --sitemap https://www.example.com/sitemap.xml --markdown
marque audit --urls pages.txt --json
grep pricing pages.txt | marque audit --urls - --emit-paths > paths.json
marque audit --dir ./dist --public --url-origin https://www.example.com
```

Each page gets the same policy, rewrite and analysis as in `marque check`, with
optional [content contracts](#content-contracts). The audit is read-only.
It sends one `GET` per page, plus one for a
sitemap URL, each with only a `User-Agent`, and never follows a redirect.

### Input

Give exactly one of these:

| Option | Notes |
|---|---|
| `--urls <file>` | UTF-8 text with one `http(s)` URL per line, up to 1 MiB, or `-` for stdin. Blank lines and lines starting with `#` are ignored. One unusable URL refuses the whole list before anything is requested, and the error gives its line number |
| `--sitemap <url-or-file>` | An uncompressed XML sitemap of up to 10 MiB. From a URL, only pages on that same origin are checked. A sitemap index, a DOCTYPE and malformed XML are refused. For an index, audit one of the sitemaps it lists. A local file may list any origin, as a `--urls` list may |
| `--dir <path> --public` | The `*.html` files of a local static build. Nothing is fetched. `--public` is required, because each file is checked as a simulated public response (`simulated: true`) |

An entry with a query string or a fragment is skipped and counted, because enrolled
paths match without them. So are duplicates, and in a sitemap also unusable URLs. When
more pages are left than `--max-urls`, the first ones are checked, in the order of the
list or sitemap, and the report says how many were not.

**Paths in a static build** follow the static and Vercel adapters: `index.html` is `/`,
and both `a/index.html` and `a.html` are `/a`. If both exist, `a/index.html` is used.
Error pages (`404`, `500`, `_error` and `_not-found`), symlinks, and the folders
`node_modules`, `_next`, `_marque` and any whose name starts with a dot are left out.
Your host may serve a page at another path, such as `/a/` or `/a.html`, so
enroll the one that answers `200`.

### Options

| Option | Notes |
|---|---|
| `--url-origin <origin>` | `--dir` only. The site's public origin, such as `https://example.com`. Never fetched. Needed with `--actions`, and then it must be `https:`, or `http:` on a loopback host |
| `--markdown`, `--markdown-by-accept`, `--user-agent <ua>`, `--timeout-ms <ms>`, `--max-bytes <n>` | As in [`marque check`](#options), for every page. The timeout also covers fetching the sitemap |
| `--actions <file>` | The site's [configured actions](#configured-actions), read once. A refused file stops the audit before any request. A page that is itself an action's endpoint is an `error` (`page_is_action_endpoint`), and so is a live page that has an action but is on plain `http:` (`actions_need_https`). The report counts the entries that match no audited page and gives their positions, from 0 |
| `--concurrency <n>` | Pages checked at once, `1..8`, default `4` |
| `--contracts <file>` | Load [content contracts](#content-contracts) once before any request. Each contracted path must be audited and pass on every listed origin that has it. Other paths get the ordinary checks |
| `--max-urls <n>` | Pages checked in total, `1..200`, default `50` |
| `--json` | Machine-readable report on stdout |
| `--emit-paths` | Prints only the JSON array of recommended paths on stdout, and a one-line summary on stderr. With `--json` you get the full report, which always has `recommendedPaths` |

### Exit codes

| Code | Meaning |
|-----:|---------|
| 0 | At least one page passed, no page had an error and all contracted paths passed. Other pages may still need review, be blocked or be bypassed |
| 1 | No page passed and at least one is `blocked`, or a contracted path was missing, over the limit or failed to pass. Errors still take precedence |
| 2 | No page passed or is blocked, and at least one needs `review` |
| 3 | Every page was a `bypass` |
| 4 | At least one page had an `error`, or the input could not be read or has no page to audit. After a page error the report and the passing paths are still printed |
| 5 | Bad arguments |

### Report

The summary has the number of pages for each verdict, decoded bytes before and after,
the most common findings, a line for each page, and the recommended paths:

```text
Pages (most bytes saved first)
  Verdict  HTML     Markdown  Path
  review   1.4%     25.3%     /tool (js_action_registration_hint)
  pass     32.3%    38.9%     /pricing
  bypass   -        -         /app (html_shell)

Recommended enrolled paths (1)
[
  "/pricing"
]
```

- **Only `pass` pages are recommended.** If a list has the same path on several origins,
  it must pass on all of them. If `--max-urls` left one of them out, the path isn't
  recommended either, and `uncheckedPaths` counts it.
- **Paths that can't be used are withheld** and counted in `withheldPaths`. The report
  can't show a path in full if it is over 160 characters or has a token-like segment
  or an embedded URL. An empty segment (`//`), a `*` or a `%` that isn't a valid
  escape is withheld too, because some adapters refuse such a path.
- **Your adapter may accept fewer paths.** Vercel and AWS refuse any `%`, so also
  escapes such as `%20`. Vercel also refuses `:`, `+`, `(`, `)`, `[`, `]`, `{` and `}`.
  The static build looks for a file with the escape in its name, and refuses a path
  that ends in `/`, except `/` itself. Cloudflare takes all of these, but a path with a
  comma must be set in `paths` in code, because `MARQUE_PATHS` is split at commas.
- **A pass covers markup and policy only.** Check live cache and staging behavior before
  you enroll a path. After `--dir`, also audit the live URLs.
- **Totals** count pages with a rewrite (`rewritten`, which includes `review` and
  `blocked`) and pages that passed (`passing`). The Markdown totals cover only pages
  where Markdown was served, so their "before" can differ from the HTML one.
- **Pages are ranked** by the bytes saved in the format a reader gets: Markdown when
  it was served, else compact HTML.

`--json` has `verdict`, `exitCode`, `mode` (`urls`, `sitemap` or `dir`), `simulated`,
`input` (what was found, skipped and not audited), `options`, `counts`, `totals`,
`topFindings`, `pages`, `recommendedPaths`, `withheldPaths`, `uncheckedPaths` and
`nextAction`. With `--actions` it also has `configuredActions`: the `total`, and the
positions of the `unmatched` entries. Each page has `path`, `verdict`, `status`,
`reason` (for a bypass or an error), `topFinding`, `bytesBefore`, `html`, `markdown`
(only with `--markdown`), `configuredActions` (counts, only with `--actions`) and
`findings` as codes. When there's more than one response blocker, `blockers`
lists them and each contributes once to `topFindings`. Run `marque check`
on one page for the full messages. With `--contracts`, the report includes
`contracts.total` and `contracts.unmet`, the zero-based positions of paths
that were missing or did not pass. Check the exit code before using
`--emit-paths` in CI, since it still lists other passing paths.

The [privacy rules](#privacy) of `marque check` apply. The report also leaves out origins,
response headers, local file names and the URLs it skipped.

## marque rehearse

Try a task against a local test site and check the events it records. Include
an `answer` key in the task to grade the reader's structured reply as well. A run
can fail for a missing lookup, a repeated booking or a final charge above a
limit. Only use trusted test modules. The site and runner execute as Node code
with your permissions. The [guide](REHEARSE.md) includes a working offline
example and how to connect an assistant.

```sh
marque rehearse --task task.json --site site.mjs --runner runner.mjs --runs 3
```

## marque evaluate

Compare one task against the original page, compact HTML and Markdown. Supply
`--actions` for two extra attempts per round with configured actions enabled.
Each attempt needs the requested variant, an exact structured answer, the
required site events and no forbidden actions. See the [evaluation guide](EVALUATE.md)
for the offline demo, an optional model CLI runner and the report fields.

```sh
marque evaluate --task task.json --site origin.mjs --runner reader.mjs --runs 2 --json
```

## marque measure

Requests one live URL as a browser and as an AI reader, then compares
transferred bytes and time to first byte (TTFB).

```sh
marque measure <url> [--rounds N] [--json]
```

**It sends 3 real requests per round: the original page, compact HTML and
Markdown. They may count in your analytics.** `--rounds` defaults to `1`, with a
maximum of `5`.

For options, exit codes, header checks and privacy, see
[`cli/MEASURE.md`](MEASURE.md).

## marque report

Summarizes recorded events, one JSON object per line, from one local file or
stdin: how often each assistant got the compact page.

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

It reads three kinds of event, mixed in any order:

- `marque.response.v1`, one of the three named readers, with or without `metrics`
  and `agent`. Reader totals and `compactShare` come from these alone.
- `marque.agent_observation.v1`, any other agent an adapter recorded with
  `observeAgents` on. These get their own summary, `agentObservations` in `--json`.
  They never count toward reader totals or `compactShare`, and are not reported as
  invalid lines.
- `marque.action.v1`, opt-in events for the actions a site configures. When any are
  counted, they get their own summary too, `actions` in `--json` and an "Action
  events" section in the text. A log without them gives exactly the same JSON and
  text as before.

Action events are counted by:

- action identifier, the alias the site chose, and page
- stage: `exposure`, `invocation`, `outcome` or `conversion`
- reader, which is optional: `null` in the event when unknown or unreported, shown as
  `unknown/unreported` in the text and as `unreported` (in `readers`) or
  `(unreported)` (in `byReader`) in `--json`
- exposure format, `html` or `markdown`, for `exposure` events only: `exposure formats`
  and the "Exposure formats" table in the text, `formats` and `byFormat` in `--json`.
  Events of the other stages have no format and are not listed as unreported, so
  `byFormat` is `[]` when there are no exposures.
- outcome: `success`, `unavailable`, `invalid` or `error`, recorded on `outcome` only

When action events are all a log has, the text leaves out the empty reader totals and
the notes about them. In a mixed log, the scope note says it applies to the reader
totals above it, not to action events.

Each count is independent. The report derives no conversion ratios or attribution
from them and joins no users or sessions. An event that carries anything else, such
as a raw URL, endpoint, parameter or personal data, is an invalid line, and its
content is never printed.

Up to 200 actions (`maxActions`) and 200 pages (`maxPages`) get rows of their own.
Later ones are added up as `(other)` and the report says so. These limits are
separate from the ones for reader events and agent observations, so neither can use
up the other's rows. Like the report's other limits, `maxActions` and `maxPages` are
programmatic (`limits` in `cli/report.mjs`), not CLI flags. `--environment` filters
action events like any other.

Two things to know when you read a report:

- **`observeAgents` doesn't measure anything.** Without `metrics`, its events have a
  `format` but no time, region or compressed sizes. The text summary then leaves out
  the latency, region and compression figures instead of filling them with `n/a`. In
  `--json`, `input.metricsCoverage` counts how many reader events have each
  measurement: `eventsWithMetrics`, `formatReported`, `latencyMeasured`,
  `regionReported` and `compressedEstimated`.
- **Reason counts are bounded.** Up to 64 different reasons are listed for each
  result, and any beyond that are added up as `(other reasons)`. The limit fits all
  37 reasons an `original` result can have in `marque.agent_observation.v1`, so
  none are cut off.

For recording events, what the numbers mean, limits and privacy, see the
[analytics guide](../analytics/README.md).
