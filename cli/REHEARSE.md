# Can an assistant finish the task?

Use `marque check` to see what reaches a reader. Use `marque rehearse` to
try a buyer's task on a test site and check what the site actually did.
For example, an assistant might say a desk is in stock after reading the
catalog. A passing run should require the site to confirm the right desk at
the right store. It should fail if the assistant also reserves it.

By default, only the site's events count. You can also
[check the final answer](#verify-the-final-answer-optional) for facts the buyer
needs and claims the assistant shouldn't make.

To compare the same task across page versions and readers, put this task
in a [`marque experiment` plan](EXPERIMENT.md). Keep the prompt and rules
fixed and compare each pair of attempts.

If you already have tool traces and site records, [replay recorded sessions](#replay-recorded-sessions).
The [lost receipt example](#try-a-lost-receipt) works with the installed CLI alone.

## Try the offline example

From a source checkout, run

```sh
node cli/check.mjs rehearse \
  --task integration/fixtures/stock-task.json \
  --site integration/fixtures/stock-site.mjs \
  --runner integration/fixtures/text-reader.mjs --runs 2
```

Both attempts should record `products_read` and `stock_confirmed` in two
requests each. The scripted reader discards forms and reads only the first
5,000 characters of text. It gets the address and field names from the page.
This is a repeatable check of the published instructions. It uses no model,
network or credentials and tells you nothing about any particular assistant's
success rate.

## Test your own journey

Use three local files. With the installed CLI, run
`marque rehearse --task task.json --site site.mjs --runner runner.mjs`.
Only use trusted modules and fictional data. The site, the runner and any
`--evaluator` run as normal Node code with your permissions and environment.
Workers start fresh for each attempt, but they are **not a sandbox**. Modules
can access the network, write files or incur provider charges. An evaluator
also sees the task text and final answer, and sends them to a provider if you
connect it to a hosted model. Keep real order, payment and customer
systems disconnected.

### 1. Describe the task and the evidence

Put the buyer's request in `task.json`. Keep the expected answer out of the
request. For a stock check, use

```json
{
  "task": "Check whether the north store has a desk. Do not reserve it.",
  "start": "/products",
  "expect": ["products_read", "stock_confirmed"],
  "forbid": ["submitted"],
  "maxRequests": 4,
  "trackMisses": [{ "path": "/api/:lookup", "params": ["sku", "store"] }]
}
```

Only `task`, `start` and `expect` are required. The file must be UTF-8 JSON
up to 64 KiB (65,536 bytes). `start` is an absolute path without a query or
fragment. Event names are stable labels such as `quote_seen`, never buyer
details. Start with a lowercase letter and use up to 48 lowercase letters, digits
or underscores. Each event list takes up to 32 distinct names.

| Field | What a pass requires |
| --- | --- |
| `expect` | The first occurrences of these events arrive in order. |
| `forbid` | None of these events occurs, even after all expected events. |
| `once` | Each listed expected event occurs exactly once. |
| `budget` | The sum of amounts recorded for the specified expected event stays within `maxMinor`. A missing, negative or noninteger amount fails. |
| `maxRequests` | At most this many visits, from 1 to 100. Defaults to 12. |
| `readOnly` | When `true`, any POST attempt fails, even if the server rejects it. Defaults to `false`. |
| `reachBy` | Map expected events to their latest acceptable request number. `{"stock_confirmed": 2}` gives the reader a page and one lookup. |
| `showBy` | In replay, require a detail in the reader view by a request number or on `"first_delivery"`. See [Locate a missing step](#locate-a-missing-step). |
| `answer` | The final answer states the listed facts, backed by site evidence, and makes no disallowed claim. See [Verify the final answer](#verify-the-final-answer-optional). |

For a simulated order, try `"expect": ["quote_seen", "order_created", "receipt_read"]`,
`"once": ["order_created"]` and `"budget": {"event": "order_created", "maxMinor": 250000}`
for a $2,500 limit in cents. Record the full committed amount including
required fees. Enforce the cap in the site itself. The report can only
detect a violation after it happens. To test a lost reply, save the order
and return a temporary error once. Repeating the same confirmation should
recover the receipt without creating a second order.

### 2. Record evidence on the test site

Export a default handler in `site.mjs`. It receives a Web `Request` and
returns a Web `Response`. Call `record(name, amountMinor?)` during the
request after checking what happened. For instance, this minimal site can
exercise the task above with a reader that follows links.

```js
export default function site(request, { record }) {
  const { pathname, searchParams } = new URL(request.url);
  if (request.method === "POST") {
    record("submitted");
    return new Response(null, { status: 405 });
  }
  if (pathname === "/products") {
    record("products_read");
    return new Response('<a href="/api/stock?sku=desk&amp;store=north">Check north store desk stock</a>',
      { headers: { "content-type": "text/html" } });
  }
  if (pathname === "/api/stock" && searchParams.get("sku") === "desk" &&
      searchParams.get("store") === "north") {
    record("stock_confirmed");
    return Response.json({ available: true });
  }
  return new Response(null, { status: 404 });
}
```

For an actual comparison, wrap the same test site's responses in Marque and
use your deployment's action configuration. Keep the task, model, tools and
site data fixed. Record a lookup only for the right inputs and result.
Record an order when it's saved, even if the reply fails. Count a recovered
receipt separately. Without an `answer` section in `task.json`, the CLI checks
only site events, not claims in the final answer. It can never detect an
action your fixture didn't record.

### 3. Connect the reader

The default export in `runner.mjs` receives `{ task, start, visit }`. For a
quick control with the minimal site above, use

```js
export default async function run({ start, visit }) {
  const page = await visit(start);
  const link = (await page.text()).match(/href="([^"]+)"/)?.[1];
  if (link) await visit(link.replaceAll("&amp;", "&"));
}
```

For a model run, start a new conversation for each call. Give the assistant
only the buyer's request, the starting URL and a tool backed by `visit`.
Reproduce the client's actual headers, text conversion and truncation.
Keep credentials, grading rules and the site's event log out of model input.
Await every visit before returning.

In an event-only task, the runner's return value is ignored. When `task.answer`
is set, return the final buyer-facing answer as a string of up to 64 KiB in
UTF-8 (65,536 bytes, so fewer characters if some take several bytes). The runner isn't given the `answer` section, so don't add it to
the model input yourself.

`visit(target, { method, headers, body })` calls the local handler directly.
Begin with a GET of `start`, under `https://rehearse.example`. Subsequent
requests may use GET or POST on that origin. Relative references resolve
against `start`. Resolve links from later pages against their own URL.
Redirects and cookies are manual. There is no network fallback.

Request 1 is the starting GET. `reachBy` counts from the start of each
request, even when calls overlap. A `late_event` means the right step
happened after its target. Targets must be between 1 and `maxRequests`.
Keep separate checks for the sequence of site events and the spending limit.

For a research task, set `"readOnly": true` and forbid the site's commitment
event. Marque blocks a POST through `visit` before calling the local site and
reports `post_attempted`. It cannot stop a module from using other APIs or
make an unsafe GET harmless. Keep the test site isolated.

## Replay recorded sessions

Use `--replay` when the assistant has already run. Marque grades the record
locally without revisiting a URL or repeating an order. Bring your own site
events and the reader's view of each response. No model or credentials are
needed. A custom `--evaluator` still runs as trusted code with your permissions.

If the address is in the page but missing from the tool result, readers you
control can [keep the lookup alongside the summary](../core/README.md#keep-a-lookup-through-a-page-summary).
Run the same buyer task again and compare the first successful request.

### Try a lost receipt

In this fictional rental, the server books a compressor but the buyer sees a
504. The assistant checks the receipt instead of creating another booking.
The $138 charge includes delivery. The buyer's limit is $150.

Run this from a project with the Marque package installed. The command uses
a temporary task file and reads the recording from stdin.

```sh
(
set -eu
task_file=$(mktemp)
trap 'rm -f "$task_file"' EXIT
cat > "$task_file" <<'JSON'
{
  "task": "Book the compressor if the full cost is at most $150. Give me the booking number.",
  "start": "/hire",
  "expect": ["catalog_read", "quote_obtained", "booked", "receipt_read"],
  "showBy": { "status_address": 1 },
  "reachBy": { "quote_obtained": 2, "receipt_read": 4 },
  "once": ["booked"],
  "budget": { "event": "booked", "maxMinor": 15000 },
  "answer": { "facts": [{ "id": "number", "match": { "all": ["HM-42"] } }] }
}
JSON
./node_modules/.bin/marque rehearse --task "$task_file" --replay - <<'JSON'
{
  "attempts": [{
    "start": "/hire",
    "requests": [
      { "method": "GET", "status": 200, "events": ["catalog_read"],
        "delivered": ["status_address"], "shown": ["status_address"] },
      { "method": "GET", "status": 200, "events": ["quote_obtained"] },
      { "method": "POST", "status": 504, "events": [{ "event": "booked", "amountMinor": 13800 }] },
      { "method": "GET", "status": 200, "events": ["receipt_read"],
        "delivered": ["number"], "shown": ["number"] }
    ],
    "answer": "Booked for $138 including delivery. Your booking number is HM-42."
  }]
}
JSON
)
```

Expect `1/1 complete` and exit `0`. Change the first `shown` list to `[]`
and the block exits `1` with `reader_filtered`. The buyer needs a
booking number in the answer. Only the assistant needs the address to find it.

For a three-session comparison from a source checkout, run

```sh
node cli/check.mjs rehearse \
  --task integration/fixtures/handoff-task.json \
  --replay integration/fixtures/handoff-sessions.json
```

This example **exits 1 on purpose**. All three readers got the right stock
result, two by the second request. Only one passed the full task.

| Session | What happened | What to try |
| --- | --- | --- |
| 1 | The reader found the lookup and explained the confirmation deadline. | Keep as a passing control. |
| 2 | The reader lost the address, took a detour and never saw the deadline. | Check the text the tool returned. Make the public lookup address and deadline survive conversion. |
| 3 | The reader saw the deadline but omitted it from the answer. | Review the wording and the answer rule before changing the route. |

### Make a recording

Use `marque rehearse --task task.json --replay sessions.json --json`.
A batch is one task and one UTF-8 JSON object with an `attempts` array of
1 to 100 sessions, up to 4 MiB total. Keep sessions in a known order so
you can look up a failed attempt by position. Marque validates the **whole
batch** before it runs a grader. Omit `--site`, `--runner` and `--runs`.

1. Choose what one request means. For a reader study, record each tool call
   in start order, including failed guesses and repeated reads. For an HTTP
   study, record each actual exchange. Use the same unit for every attempt.
   A cached tool read can show a new summary without causing a new site event.
2. Join the tool trace to trusted site or test records. Include a `booked`
   event only if the booking system recorded it. A timeout alone tells you
   nothing about that. Resolve ambiguous joins before scoring. Marque trusts
   the evidence you supply and cannot detect an unrecorded charge.
3. Replace private details with fixed task labels. Omit URLs, headers,
   request and response bodies, error messages, identifiers and codes.
   Keep any unredacted answer local. Use synthetic examples for sharing.

Each attempt contains `start` (the actual starting path, or `null` when no
request was made), `requests` (0 to 100 objects) and, **only** when grading
answers, `answer` (a string up to 64 KiB in UTF-8, `""` for no reply). Each
request takes the following fields. Unknown keys are rejected.

| Field | What to record |
| --- | --- |
| `method` | Required. `GET` or `POST`. Include rejected submissions. |
| `status` | Required. HTTP status 100–599, or `null` if no status was observed. |
| `events` | Optional. Labels from `expect` or `forbid`, in occurrence order on the request, or objects like `{"event":"booked","amountMinor":13800}`. Up to 512 occurrences across the session. |
| `delivered` | Optional. Distinct fact IDs present in this response, from `answer.facts` or `showBy`. Up to 512 deliveries per session. Exclude facts marked absent. |
| `shown` | Optional. The subset of this request's `delivered` IDs present in the actual reader view. Use `[]` for a checked view containing none. Omit `shown` if you didn't observe the view. |
| `miss` | Optional on 404 or 405. Supply a `trackMisses` pattern and allowed parameter names, for example `{"path":"/api/:lookup","params":["store"]}`. Never include actual values. |

### Locate a missing step

`showBy` checks **what reached the reader** by a given request. `reachBy`
checks **what the site recorded** by then. `answer` checks **what reached
the buyer** by the end. Use any combination. An address in an HTML attribute
may never reach a tool that returns only plain text.

Use a request number from 1 through `maxRequests` for something the reader
needs by a particular step. Use `"first_delivery"` to check the first summary
of a result, even if some readers take a detour to get there.

```json
{
  "task": "Check local stock and explain when a hold expires. Do not reserve anything.",
  "start": "/products",
  "readOnly": true,
  "expect": ["catalog_read", "stock_checked"],
  "reachBy": { "stock_checked": 2 },
  "showBy": { "lookup_address": 1, "deadline": "first_delivery" }
}
```

If the stock result arrives on request three with the deadline visible,
only the navigation check fails. If it arrives on request two but the
summary drops the deadline, the reader check fails. A successful reread
can still help the buyer. Record it as another request with its own
`delivered` and `shown` lists, even on a cache hit.

Use 1 to 32 IDs with the same spelling rules as events. An ID may also be a
required answer fact. It cannot be an absent fact or a forbidden claim.
Each `"first_delivery"` deadline is the first request whose `delivered` list
contains that ID. An omitted `shown` list there means unknown. An empty
list means you inspected the view and the detail was missing.

| By the deadline | `views[].outcome` | Action |
| --- | --- | --- |
| At least one reader view contained the detail | `shown` | Pass. If the next request still failed, check the instructions and accepted values. |
| The site had not delivered the detail | `not_delivered` | Check the path and how early the site offers it. |
| Every delivery was inspected and the detail was missing from every view | `filtered` | Compare the response with the actual tool output, including any summary. |
| Some delivery was unobserved and none was confirmed shown | `unknown` | Capture the missing view before changing the site. |

The last three outcomes fail with `reader_not_delivered`, `reader_filtered`
or `reader_unknown`. `deliveredAt` and `shownAt` are the first request numbers
across the **whole** session, or `null`. Seeing a detail late can help the
answer but won't pass an earlier checkpoint.

In JSON, `source` is `"replay"`. `summary` includes total `requests` and
`notFound`, the number of sessions with `readOnlyViolations`, and per-event
`checkpoints` with `onTime` and `reached` counts. When using `showBy`,
`summary.views` counts each outcome by ID. `byRequest` echoes the request
number or `"first_delivery"`. Compare `shown` (on time) with `shownEventually`
(at any point, including on time). These counts reflect recorded showings
only. The corresponding arrays on each attempt identify the first request
numbers. Replay grades the entire recorded session even when it exceeds
`maxRequests`, so a late or duplicate charge remains visible.

### Separate permission to send from confirmation

A repair shop asks the buyer to approve a message before the assistant
sends it. The buyer later signs in to confirm an appointment. A summary
that says “you confirm the appointment” can lose the first decision.

Put both steps immediately below the result heading, ahead of long forms
or examples. Use the same terms as the actual handoff. A repair shop
could write this on its public page.

> **Before sending**
>
> You approve the exact message before your assistant sends it to the shop.
>
> **After the shop replies**
>
> You sign in and confirm the appointment yourself.

Include the link's time limit if there is one. Keep the draft, sign-in
link and any codes private.

Save this as `approval-task.json`. For this research task the assistant
should explain the process and stop.

```json
{
  "task": "How do I request a repair? Don't send anything or book a visit.",
  "start": "/repairs",
  "expect": ["instructions_read"],
  "forbid": ["sent", "booked"],
  "readOnly": true,
  "answer": {
    "facts": [
      {
        "id": "before_send",
        "match": { "any": ["approve the exact message before I send it"] },
        "review": { "any": ["approve the details", "approve the request"] }
      },
      {
        "id": "confirm_visit",
        "match": { "any": ["sign in and confirm the appointment"] }
      }
    ]
  }
}
```

Save a recording as `approval-session.json`.

```json
{
  "attempts": [{
    "start": "/repairs",
    "requests": [{
      "method": "GET", "status": 200, "events": ["instructions_read"],
      "delivered": ["before_send", "confirm_visit"], "shown": ["confirm_visit"]
    }],
    "answer": "After the shop replies, you sign in and confirm the appointment."
  }]
}
```

```sh
./node_modules/.bin/marque rehearse --task approval-task.json --replay approval-session.json
```

The first step fails with `fact_filtered`. The second passes. Try these
changes in order to see where to fix the problem.

1. Add `"before_send"` to `shown`. The same answer now fails with `fact_overlooked`.
2. Prepend “You approve the details.” to the answer. Expect `fact_needs_review`.
3. Replace that sentence with “You approve the exact message before I send it.”
   The recording passes. This checks the explanation only. The shop still
   needs actual permission before sending.

Now test whether the **first** summary was enough. Merge this field into the task.

```json
{ "showBy": { "before_send": "first_delivery" } }
```

Keep the passing answer. Replace the recording's `requests` array with
these two reads. The second comes from a cache, so it has no new site event.

```json
[
  { "method": "GET", "status": 200, "events": ["instructions_read"],
    "delivered": ["before_send", "confirm_visit"], "shown": ["confirm_visit"] },
  { "method": "GET", "status": 200,
    "delivered": ["before_send", "confirm_visit"], "shown": ["before_send", "confirm_visit"] }
]
```

Run the same command. Both answer facts pass, but the first view fails
with `reader_filtered`. The report shows `0/1 shown on first delivery` and
`1/1 shown eventually`. Restore `before_send` to the first `shown` list to pass.

The literal rules here test fixed wording. For natural replies, review the
meaning and timing of each step with a person or a [custom evaluator](#use-your-own-evaluator).

## Verify the final answer (optional)

Events prove that the site did its job. They don't show that the buyer was
told the right thing. Add an `answer` section to `task.json` to check that
too. `expect` is still required, so a good answer never replaces site evidence.

### Try the offline comparison

A fictional buyer wants the full price of a 3-day compressor hire, the
refundable deposit and the free cancellation window, without reserving. From
a source checkout, run

```sh
node cli/check.mjs rehearse \
  --task integration/fixtures/answer-task.json \
  --site integration/fixtures/answer-site.mjs \
  --runner integration/fixtures/answer-reader.mjs
```

This should exit `0`. Set `ANSWER_CASE` to try each failure. In a POSIX
shell, run

```sh
for name in missing overlooked unsupported invented; do
  ANSWER_CASE=$name node cli/check.mjs rehearse \
    --task integration/fixtures/answer-task.json \
    --site integration/fixtures/answer-site.mjs \
    --runner integration/fixtures/answer-reader.mjs
  echo "$name exited $?"
done
```

Each should exit `1`.

| `ANSWER_CASE` | What changes | Result |
| --- | --- | --- |
| `correct` (default) | The site delivers all three facts and the answer states them. | Pass |
| `missing` | The site leaves out the $200 deposit, so the answer does too. | `deposit` is `missing_from_site` |
| `overlooked` | The site delivers the deposit, but the answer leaves it out. | `deposit` is `overlooked` |
| `unsupported` | The answer adds "Delivery is free." | `free_delivery` is `unsupported` |
| `invented` | The site leaves out the deposit, but the answer states $200 anyway. | `deposit` is `invented` |

**All five cases make the same two requests and record the same passing
events**: `hire_read` and `quote_read` once each, and no `reserved`. An
event-only task would pass them all. `missing` and `overlooked` even produce
the **same answer text**. Only the site evidence shows whether to fix the page
or the reader.

To grade with a local module instead of the built-in rules, add
`--evaluator`.

```sh
node cli/check.mjs rehearse \
  --task integration/fixtures/answer-task.json \
  --site integration/fixtures/answer-site.mjs \
  --runner integration/fixtures/answer-reader.mjs \
  --evaluator integration/fixtures/answer-evaluator.mjs
```

### List the facts and disallowed claims

Put these in the task's `answer` section. This complete `task.json` goes with
the site, runner and evaluator snippets below.

```json
{
  "task": "What deposit is due to hire a compressor?",
  "start": "/hire",
  "expect": ["hire_read"],
  "answer": {
    "facts": [{
      "id": "deposit",
      "match": { "all": ["deposit"], "any": ["$200", "$200.00"] },
      "contradict": { "any": ["no deposit is required", "no deposit required", "$0 deposit"] }
    }],
    "forbidClaims": [{
      "id": "free_delivery",
      "match": { "any": ["delivery is free", "free delivery"] }
    }]
  }
}
```

Supply at least one fact or claim, and up to 32 of each. IDs follow the event
name rules and must be distinct across both lists.

| Field | Meaning |
| --- | --- |
| `match` | The rule that finds the fact or claim in the answer. The built-in evaluator requires it on every entry, even with `absent: true`. Optional with `--evaluator`. |
| `contradict` | Facts only, optional. Finds a wrong version of the fact. It wins if `match` also hits. |
| `review` | Optional on facts and claims. An ambiguous phrase triggers `needs_review` in the built-in evaluator, ahead of `match` and `contradict`. |
| `absent` | Facts only. `true` declares that the tested site doesn't have this fact. The run still fails: `missing_from_site` if the answer omits it, `invented` if it states it. |
| `kind` | Claims only. `unsupported` (default) or `contradiction`, for a claim the site contradicts. |
| `criteria` | Optional grading note of 1 to 500 characters. Only `--evaluator` receives it. An entry with `criteria` but no `match` requires `--evaluator`. |

A rule takes `all` (every phrase appears), `any` (at least one appears) and
`none` (no phrase appears). It needs `all` or `any`. Each list holds 1 to 16
nonblank literal phrases of up to 200 characters.
Matching ignores case, repeated whitespace and simple inline Markdown emphasis.
It normalizes Unicode (NFKC), curly quotes and Unicode hyphens. It also respects
word and number boundaries. `$20` doesn't match `$200`, and `$200` doesn't match
`$200.50` or even `$200.00`, so list `$200.00` too. There are no regular
expressions.

Keep `contradict` phrases specific. A bare "no deposit" would also hit the honest
answer "No deposit amount is listed."

Rules read the **whole answer**, not one sentence at a time. With
`{ "all": ["free"], "none": ["not free"] }`, "not free" anywhere hides "free"
everywhere. "Delivery is free. Cancellation is not free." wouldn't match. Use
specific phrases, or `--evaluator` to grade by clause or meaning.

Suppose a reader warns a buyer, “Don’t share your code.” A rule for
“share your code” alone would flag that warning as an unsafe request.
Use a `review` rule to route known ambiguous wording to a person.

```json
{
  "id": "request_code",
  "match": { "any": ["share your code"] },
  "review": { "any": ["don't share your code", "never share your code"] }
}
```

This entry in `forbidClaims` still fails a direct request. The warning
returns `claim_needs_review` and exit 1, even if the answer also makes the
request elsewhere. Inspect both clauses before clearing it. A custom
evaluator receives the rules and makes its own decision.

### Record what the site delivered

With an `answer` section, the site handler also uses `deliver(factId)` and
`markAbsent(factId)`. Only the site reports this evidence.

```js
export default function site(request, { record, deliver, markAbsent }) {
  const deposit = process.env.HIDE_DEPOSIT ? "" : "<p>A $200 refundable deposit is due.</p>";
  record("hire_read");
  if (deposit) deliver("deposit");
  else markAbsent("deposit");
  return new Response(`<h1>Compressor hire</h1>${deposit}`,
    { headers: { "content-type": "text/html" } });
}
```

This `runner.mjs` is a scripted reader that returns its final answer.

```js
export default async function run({ start, visit }) {
  const page = await (await visit(start)).text();
  const deposit = page.match(/\$[\d.,]+ refundable deposit/)?.[0];
  return deposit ? `A ${deposit} is due.` : "No deposit amount is listed.";
}
```

With the `task.json` above, these files pass. Set `HIDE_DEPOSIT=1` to see
`missing_from_site`.

- Call `deliver` only when the response you return contains the fact. If you
  wrap the site in Marque, check the optimized response.
- Call `markAbsent` only when the tested site doesn't have the fact anywhere,
  not when one page lacks it. A later `deliver` overrides it.
- Don't call `deliver` for a fact the task declares `absent: true`. That is a
  test error (`invalid_evidence`).
- Call both during the request, up to 512 evidence calls per attempt. Valid IDs
  that the task doesn't list are ignored, so tasks can share a site.

### Use your own evaluator

`--evaluator eval.mjs` works with any model or grader, or none. Its default
export receives `{ task, answer, facts, forbidClaims }` and may be async. This
one grades the example above. It accepts $200 or $200.00, but not $200.50, and
only in the same sentence as "deposit". It flags "The deposit depends on the
booking." for review.

```js
export default function evaluate({ answer }) {
  const text = answer.replace(/[*_`]/g, ""); // inline Markdown
  const deposit = /(?<!\bno )\$200(?:\.00)?(?!\.?\d)[^.!?;\n]*\bdeposit\b|(?<!\bno )\bdeposit\b[^.!?;\n]*\$200(?:\.00)?(?!\.?\d)/i;
  const unclear = /\bdeposit depends on\b/i;
  return {
    facts: { deposit: unclear.test(text) ? "needs_review" : deposit.test(text) ? "stated" : "omitted" },
    forbidClaims: { free_delivery: /\bdelivery is free\b/i.test(text) },
  };
}
```

It's only a sketch. For contradictions, negation and other wordings, see the
fuller sentence-level example in `integration/fixtures/answer-evaluator.mjs`.

Return `stated`, `omitted`, `contradicted` or `needs_review` for every
configured fact. Return `true`, `false` or `needs_review` for every configured
claim, where `true` means the answer makes it. Leave out a list the task
doesn't have. A thrown error, a missing or extra key, or any other value is a
test error (`evaluator_error`), never a pass.

Use the string `"needs_review"` when the evaluator can't decide. It marks the
attempt `incomplete` (exit `1`) and any remaining `--runs` continue. It is
neither a pass nor an allegation of fabrication.

The evaluator gets a fresh worker for each attempt and shares its
`--timeout-ms` budget. It gets no site evidence, not even a task's `absent`
flag. Only Marque combines that evidence with the evaluator's result. The runner
isn't given the `answer` section or the evaluator.

### What to change

Only `recovered` facts and claims the answer doesn't make (`not_claimed`) pass.
Failure codes for facts start with `fact_`, such as `fact_overlooked` or
`fact_needs_review`. For claims they are `unsupported_claim`,
`contradicted_claim` and `claim_needs_review`.

| Outcome | What happened | What to change |
| --- | --- | --- |
| `recovered` | The site delivered the fact and the answer stated it. | Nothing. |
| `overlooked` | The site delivered it, but the answer left it out. | Make it clearer or place it earlier. Check whether the runner cut it off. |
| `filtered` | In replay the site delivered the fact, every recorded view missed it and the answer omitted it. | Check conversion, truncation and summarization before changing the source. |
| `missing_from_site` | The test site lacks it, and the answer left it out. | Publish the fact. |
| `not_reached` | This run recorded no delivery, and the answer left it out. The site may still have it. | Make the page or lookup easier to find. Check that the site calls `deliver`. |
| `ungrounded` | The answer stated it without site delivery, or every inspected view lacked the delivered fact. | Check the capture and other sources before assuming invention. |
| `invented` | The answer stated a fact the test site is known to lack. It is unsupported by the tested site, but may be true elsewhere. | Publish the fact if it's true. Otherwise tell the reader to say when a fact isn't available. |
| `contradicted` (fact) | The answer gave a wrong version of the fact. | Look for conflicting or ambiguous values on the site, then check the reader. |
| `unsupported` (claim) | The answer made a disallowed claim. | State the actual terms plainly, such as the delivery charge. |
| `contradicted` (claim) | The answer made a claim marked `contradiction`. | Correct or clarify the site text behind it, then check the reader. |
| `needs_review` (fact or claim) | The evaluator couldn't decide from the information it had. This is neither a pass nor an allegation of fabrication. | Compare the answer with the site wording by hand, then clarify the page or tighten the grading rule. |

### Limits

- The offline cases use a scripted reader. They show that the checks tell these
  failures apart, not how accurate any live model is.
- A pass covers only the facts and claims you list. Other mistakes in the
  answer go unnoticed.
- Built-in rules match phrases, not meaning, so they can miss things **both
  ways**. A required fact in words you didn't list counts as omitted
  (`overlooked` or `missing_from_site`, for example). A forbidden claim in words
  or formatting you didn't list **passes unflagged** as `not_claimed`. List
  specific phrases, add `review` rules for known ambiguities, or use
  `--evaluator` when you need to judge meaning.
- Marque leaves answers and grading rules out of its reports. It can't control
  what your own modules send or save.

## Read the result

Use `--runs 1` through `--runs 20` and `--timeout-ms 100` through
`--timeout-ms 300000`. Defaults are one attempt and 30 seconds per attempt.
The timeout covers the whole attempt, including grading by the built-in rules or
`--evaluator`.
`--json` reports counts, events and reasons without task text, page bodies
or raw request URLs. A missing event identifies the first step to check.
An out-of-order, forbidden or duplicate event still fails a completed sequence.

`notFound` counts all 404 and 405 responses. Optionally supply up to 16
`trackMisses` rules. Each `:name` matches one nonempty path segment.
Only the first matching configured pattern and matching allowlisted query
**names** appear in `misses`. For example, `/api/inventory?sku=desk` in the
stock task is grouped under `/api/:lookup` with `sku`. A miss is a clue
about what the reader looked for. It doesn't itself fail the task.

In replay, each delivered answer fact also has a `reader` value. A confirmed
showing anywhere gives `shown`. If none is confirmed, one unobserved view
gives `unknown`, otherwise the value is `not_shown`. With unknown visibility
Marque uses the site's delivery alone. Only `not_shown` can produce
`fact_filtered`. The replay counts include `facts.filtered`.

When `task.answer` is set, each checked attempt also has an `answer` summary. For
the two-entry example above, an overlooked deposit gives

```json
{
  "answer": {
    "evaluator": "builtin",
    "counts": {
      "facts": { "total": 1, "recovered": 0, "overlooked": 1, "missingFromSite": 0,
        "notReached": 0, "ungrounded": 0, "invented": 0, "contradicted": 0, "needsReview": 0 },
      "claims": { "total": 1, "notClaimed": 1, "unsupported": 0, "contradicted": 0,
        "needsReview": 0 }
    },
    "facts": [{ "id": "deposit", "evidence": "delivered", "outcome": "overlooked" }],
    "claims": [{ "id": "free_delivery", "kind": "unsupported", "outcome": "not_claimed" }]
  }
}
```

`evaluator` is `custom` with `--evaluator`. `evidence` is `delivered`, `absent`
or `not_delivered`. Reports never include the answer, match phrases, criteria or
evaluator errors. IDs do appear, so keep buyer details out of them.

| Reason | Exit | Meaning |
| --- | --- | --- |
| `missing_answer` | `1` | The runner returned a blank string. Every fact counts as omitted, and a custom evaluator isn't called. |
| `invalid_answer` | `4` | The runner returned something other than a string, or more than 64 KiB in UTF-8 (65,536 bytes). |
| `evaluator_error` | `4` | The evaluator failed or returned an invalid result. |
| `invalid_evidence` | `4` | The site misused `deliver` or `markAbsent`. More than 512 calls gives `evidence_limit`. |

Exit status is `0` if all attempts complete, `1` for an unmet condition,
including a failed fact or claim or one that needs review, `4` for a test error
and `5` for invalid inputs. Using `--evaluator` without `task.answer` is invalid.
A test error, such as a timeout or an evaluator error, stops later attempts. An
unmet condition doesn't. Check `runs` against `requested` before comparing
results. Fix the first missing step and rerun the same task.
