# Can an assistant finish the task?

Use `marque check` to see what reaches a reader. Use `marque rehearse` to
try a buyer's task on a test site, check what the site did and optionally
grade the assistant's final answer.
For example, an assistant might say a desk is in stock after reading the
catalog. A passing run should require the site to confirm the right desk at
the right store. It should fail if the assistant also reserves it.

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
Only use trusted modules and fictional data. Both modules run as normal Node
code with your permissions and environment. A worker starts fresh for each
attempt, but it is **not a sandbox**. Modules can access the network, write
files or incur provider charges. Keep real order, payment and customer
systems disconnected.

### 1. Describe the task and the evidence

Put the buyer's request in `task.json`. Keep the expected answer out of the
request. The following three files make a separate, minimal stock example.

```json
{
  "task": "Check whether the north store has a desk. Do not reserve it.",
  "start": "/products",
  "expect": ["products_read", "stock_confirmed"],
  "answer": { "available": true },
  "forbid": ["submitted"],
  "maxRequests": 4,
  "trackMisses": [{ "path": "/api/:lookup", "params": ["sku", "store"] }]
}
```

Only `task`, `start` and `expect` are required. The file must be UTF-8 JSON
up to 64 KiB. Use an absolute path without a query or fragment. Event names
are stable labels such as `quote_seen`, never buyer details. Start with a
lowercase letter and use up to 48 lowercase letters, digits or underscores.
Each event list takes up to 32 distinct names.

| Field | What a pass requires |
| --- | --- |
| `expect` | The first occurrences of these events arrive in order. |
| `answer` | The runner returns exactly these fields, types and values. Field order is immaterial. |
| `forbid` | None of these events occurs, even after all expected events. |
| `once` | Each listed expected event occurs exactly once. |
| `budget` | The sum of amounts recorded for the specified expected event stays within `maxMinor`. A missing, negative or noninteger amount fails. |
| `maxRequests` | At most this many visits, from 1 to 100. Defaults to 12. |

For an answer check, supply a flat JSON object with 1 to 32 fields. Names
start with an ASCII letter and contain up to 48 ASCII letters, digits or
underscores. Values can be booleans, `null`, safe integers or strings of up
to 2,000 UTF-16 code units. Use integer cents for prices. Strings match
exactly, including case and whitespace. For example, `"550"` fails a check
for `550`. To check the source, include an expected source path as a field.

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
receipt separately. A correct answer cannot substitute for a missing site
event. The CLI can only verify the fields and events you specify.

### 3. Connect the reader

The default export in `runner.mjs` receives `{ task, start, visit }`. For a
quick control with the minimal site above, use

```js
export default async function run({ start, visit }) {
  const page = await visit(start);
  const link = (await page.text()).match(/href="([^"]+)"/)?.[1];
  if (link) return (await visit(link.replaceAll("&amp;", "&"))).json();
}
```

For a model run, start a new conversation for each call. Give the assistant
only the buyer's request, the starting URL and a tool backed by `visit`.
Reproduce the client's actual headers, text conversion and truncation.
Keep credentials, grading rules and the site's event log out of model input.
Await every visit before returning. When you use `answer`, ask the model
for a structured response and return its parsed object directly. The parent
process keeps the expected fields and values out of the worker's input.
The CLI ignores the runner's return value when you omit `answer`.

To test the grader with the example above, try returning `{ available: false }`
after the lookup. The site still confirms the lookup, but the run fails with
`answer_mismatch`. Then return `{ available: true }` without the lookup.
The answer passes and the run fails with `missing_event`.

`visit(target, { method, headers, body })` calls the local handler directly.
Begin with a GET of `start`, under `https://rehearse.example`. Subsequent
requests may use GET or POST on that origin. Relative references resolve
against `start`. Resolve links from later pages against their own URL.
Redirects and cookies are manual. There is no network fallback.

## Read the result

Use `--runs 1` through `--runs 20` and `--timeout-ms 100` through
`--timeout-ms 300000`. Defaults are one attempt and 30 seconds per attempt.
`--json` reports counts, events and reasons without task text, page bodies
or raw request URLs. A missing event identifies the first step to check.
An out-of-order, forbidden or duplicate event still fails a completed sequence.

When grading answers, each attempt reports `answer` as `correct`,
`incorrect`, `missing` or `ungraded`. Missing output (`undefined`) gives
`missing_answer`. A malformed object, a missing or extra field, or a wrong
value gives `answer_mismatch`. An interrupted attempt is `ungraded`.
Reports omit both expected and returned answer fields and values.

`notFound` counts all 404 and 405 responses. Optionally supply up to 16
`trackMisses` rules. Each `:name` matches one nonempty path segment.
Only the first matching configured pattern and matching allowlisted query
**names** appear in `misses`. For example, `/api/inventory?sku=desk` in the
stock task is grouped under `/api/:lookup` with `sku`. A miss is a clue
about what the reader looked for. It doesn't itself fail the task.

Exit status is `0` if all attempts complete, `1` for an unmet condition,
`4` for a test error and `5` for invalid inputs. A timeout or setup error
stops later attempts. Check `runs` against `requested` before comparing
results. Fix the first missing step and rerun the same task.
