# Configured actions, end to end

A small shop whose stock checker needs JavaScript. An assistant that reads the
page can't use it, so the shop
[configures one action](../../README.md#optional-configured-actions): a read-only
`GET` endpoint that it already runs. The demo serves the page, answers the
lookups and counts every stage of `marque.action.v1`.

It needs Node.js 22+, with nothing to install. It listens on `127.0.0.1` only and
never uses the network. This is an example to copy from, not a server to deploy.

## Run it

From the repository root:

```sh
node examples/configured-actions-demo/demo.mjs
```

It takes a few seconds and stops at the first step that fails:

1. Checks the page with `marque check`, as compact HTML and as Markdown.
2. Starts the shop on a free port.
3. Visits `/products` as a browser, as `Claude-User` and as `ChatGPT-User`.
4. Looks up stock with the endpoint those pages describe: in stock, out of stock
   and a product that doesn't exist. The page's own script makes one lookup too.
5. Records a conversion from the shop's own order system.
6. Shows two of the recorded events.
7. Gives all of them to `marque report`.

The report counts the action events in a section of their own, after the reader
totals. It starts like this, shortened here:

```text
Action events (marque.action.v1, separate from reader totals)
  events            11
  stages            exposure 2, invocation 4, outcome 4, conversion 1
  outcomes          success 2, unavailable 1, invalid 1, error 0
```

### Try it by hand

```sh
node examples/configured-actions-demo/server.mjs --port 8788 --events /tmp/events.ndjson
```

Then, in another terminal:

```sh
curl -A Claude-User/1.0 http://127.0.0.1:8788/products
curl -A Claude-User/1.0 -H 'Accept: text/markdown' http://127.0.0.1:8788/products
curl -A Claude-User/1.0 'http://127.0.0.1:8788/api/availability?sku=desk&store=south'
node cli/check.mjs report /tmp/events.ndjson --environment test
```

Open the same page in a browser to see the original. `--port 0` picks a free port,
and `--fail-lookups` shows the `error` outcome. Without `--events`, events go to
stdout. `Ctrl-C` lets requests in progress finish, for up to 5 seconds, and then
finishes writing the events.

Every event here has `environment: "test"`, so `marque report` leaves it out
unless you ask for it.

## Who does what

| Stage | Recorded by | When |
| --- | --- | --- |
| `exposure` | Marque, through `onActionDelivery` | It served a page with the action added |
| `invocation` | The shop's endpoint | It got a `GET`, valid or not |
| `outcome` | The shop's endpoint | It answered: `success` in stock, `unavailable` out of stock, `invalid` for bad parameters, `error` when the lookup failed or took too long |
| `conversion` | The shop's own systems | They confirmed a result that the shop chose to count |

Marque only describes the endpoint. It never calls it, and doesn't know whether
anyone else did.

The configuration is [`actions.json`](../configured-actions/actions.json), the same
file you give to an adapter or to `marque check --actions`. All of the shop's code
is in [`server.mjs`](server.mjs).

## Keep your endpoint safe

Anyone can call a public endpoint with any values, whatever the form offers. The
one here:

- **Only reads.** `GET` changes nothing, and any other method gets a `405`. Keep
  orders, sign-ups and anything else with an effect out of configured actions.
- **Accepts only what is listed.** Both parameters must appear exactly once, with a
  value from `actions.json`, and nothing else may be sent. The form and the
  endpoint use one list, so they can't drift apart.
- **Never repeats input.** A `400` lists the allowed values, not what was sent. A
  `503` doesn't say what failed.
- **Doesn't wait forever.** A lookup that takes over 2 seconds is a `503`, counted as
  `error`. `lookupStock` gets an `AbortSignal`, so pass it on to your database or
  `fetch()` call to stop the work too.
- **Is safe to cache.** The answer depends on the two parameters alone, so it is
  `public, max-age=60`. Errors are `private, no-store`.
- **Logs no personal data.** There is no access log. Events hold the alias
  `check_stock`, never the endpoint, query, headers or IP address.

A real endpoint may also need a rate limit, which this one doesn't have.

## Read the counts separately

**Each stage is an independent total.** No event has an ID, session or user to join
it with another, so dividing one stage by another doesn't give a conversion rate:

- **An invocation needs no exposure.** The shop's own page script uses the same
  endpoint, and anyone can call it directly. The demo has 2 exposures and 4
  invocations.
- **A lookup may never be counted.** A cache can answer it for 60 seconds without
  asking the shop.
- **The assistant's name is a claim.** It comes from the `User-Agent`, which anyone
  can send. It is `null` for every other client.
- **A conversion belongs to nobody.** `recordConversion()` takes no order, user or
  earlier event, and leaves `reader` empty. It is a function, not a route, because
  a public route would let anyone add conversions.

## Use it on your site

- **Run `optimize()` in front of any shared cache or CDN.** The original page is
  `public, max-age=300` and has no `Vary`. A cache in front of Marque would answer
  assistants with the original, without the action and without an event. Adding
  `Vary: User-Agent` to the original doesn't fix this, because CDNs such as
  Cloudflare ignore it. [Routing by host](../../integration/ADAPTER_ROUTES.md) shows
  where Marque goes on each host.
- Pass your own lookup as `lookupStock`, and replace `actions.json` with your own
  action. This code refuses to start unless the file has exactly one action, with the
  required `select` fields `sku` and `store`. For anything else, change
  `loadActions()`, `readQuery()` and the page's checker together, and check every
  value of any other field type yourself.
- Set `siteOrigin` to your public origin, such as `https://example.com`, with no path.
  It must be `https`, except on a loopback address. Never take it from the request.
  If a reader's page can't carry the action, the log says `action_skipped` and why.
- Set `environment` to `production` on your live site only.
- Send events [where you want them](../../analytics/README.md#where-action-events-go)
  in place of the file. On a serverless host, pass its `waitUntil` to
  `handle(request, { waitUntil })` and `recordConversion({ waitUntil })`, or events
  can be lost when the response is sent.
- Don't count on the file or stdout for events you can't lose. A page never waits for
  them. If writing falls 1 MiB behind, new events are dropped (`events_dropped`). After
  a write error, such as a full disk or a closed pipe, all of them are until you restart
  (`events_write_failed`). For durability, use a
  [queue](../../analytics/README.md#using-a-durable-queue).
- On [another host](../../README.md#optional-configured-actions), its adapter takes
  the place of the `optimize()` call. The endpoint stays yours.

## Test it

```sh
node --test examples/configured-actions-demo/demo.test.mjs
```

CI runs this too, but `npm test` doesn't include the examples, so run it yourself
after a change.
