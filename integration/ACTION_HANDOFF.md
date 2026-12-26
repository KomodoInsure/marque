# Check a buyer handoff

An agent can check stock and give a buyer a link to reserve an item. The shop places a hold only when the buyer confirms on the shop's own page.

This guide helps you check that handoff on your own site. It uses the [example action](../examples/configured-actions/actions.json), a stock check, and a page that holds an item at a store. Replace the paths and values with yours.

| Step | Who | What happens |
| --- | --- | --- |
| 1. Read | Marque | Serves `/products` to the reader with your lookup described in it |
| 2. Look up | The reader | Calls `GET /api/availability` on your site. Marque never does |
| 3. Hand off | Your site | Answers with a link to its own page, `/hold` |
| 4. Confirm | The person | Opens the link in a browser, ticks a box that starts empty, and presses Confirm |
| 5. Complete | Your site | Places the hold, and only then counts one conversion |

Your site owns steps 2 to 5. [Rehearse the journey](../cli/REHEARSE.md) against a test version of your site and let the site's own records confirm what happened.

If an assistant also sends a message before the buyer confirms, name both
decisions in the lookup result. State what the buyer must approve before
sending, who receives it, and what the buyer later confirms themselves.
[Test the two steps separately](../cli/REHEARSE.md#separate-permission-to-send-from-confirmation)
so that explaining one cannot earn credit for the other.

## Test a lost reply

Try the [offline receipt example](../cli/REHEARSE.md#try-a-lost-receipt).
Then make your test site record the commitment and lose the response.
Check for one commitment within the approved limit, a read-only receipt
lookup and a final answer with the correct result. Count a repeated POST
separately from a second booking. A server that prevents duplicates can
still leave the buyer wondering whether the first request worked.

Run the same task through the text your reader actually sees. Some readers
discard link targets when extracting text. If the recovery route disappears,
try Markdown or print the public help address beside the link. Keep personal
receipts, private handoff links and confirmation codes out of public pages,
shared caches and test reports. Use a separate research-only case with
`readOnly: true` to catch a POST even if the test site refuses it.

## What your site must do

- **Keep lookups read-only.** Return a link only when there is something to confirm. Build it from your site's configured address, never from a `Host` header.
- **Keep the confirmation page outside Marque.** A `GET` must change nothing, whatever is in the query. Send `Cache-Control: no-store` and include `frame-ancestors 'none'` in `Content-Security-Policy`.
- **Require a separate `POST`.** On the server, reject it if the box was left empty or the `Origin` differs from your site's origin.
- **Show the commitment.** Include all mandatory fees in a final total before asking for confirmation. If the total can change, enforce the buyer's limit or ask for another review. A free hold should say what the buyer pays now and when the hold expires.
- **Prevent duplicate bookings.** Give each new confirmation a key. Validate it on the server and store it with the booking under a unique constraint. Repeating the same confirmation must return the original result. If the reply is lost, explain how to check the result or safely repeat the same request. Only promise safe retries if your booking system actually deduplicates the key.
- **Count a conversion only once the booking system confirms the hold.** A click or a thank-you page view cannot tell you whether a booking succeeded.

**None of this proves that a person pressed the button.** Software can drive a browser or send the form itself. Where that matters, keep the sign-in, payment or fraud checks that you already have.

## Check it

Use a staging site and a test item. Never use a real order or anyone's personal data.

### 1. Before you enroll the page

Run both checks. A reader may ask for either format, and a pass for one says nothing about the other.

```sh
SITE=https://staging.example.com
marque check "$SITE/products" --actions actions.json --expect-action GET:/api/availability; echo "HTML: exit $?"
marque check "$SITE/products" --actions actions.json --expect-action GET:/api/availability --markdown; echo "Markdown: exit $?"
```

Check **Action availability** in each report. It tells you whether the entire lookup fits in the first 4, 8 or 16 KiB a reader might fetch. Add `--verbose` for its exact end byte.

The second report must say `Rewrite (Markdown)`. If it says `Rewrite` alone, the page was not converted, and you checked the HTML twice. The exit is then `2` with the finding `markdown_fallback_to_html`, unless something blocks it.

| Exit | What to do |
| --- | --- |
| `0` | Go on |
| `2` | Common on pages with scripts or CSS, even when the action is complete. Under `Configured actions`, the format you checked must say `1 of 1 kept`. Then have a person read each finding, and compare the page with what `--preview` shows. Go on only if nothing that a buyer needs is missing or wrong |
| `1` | Stop. The action or an important part of the page is lost |
| `3` | Marque would leave the page as it is, so there is no action. Also normal for a page that is already enrolled: use step 2 |
| `4`, `5` | The check did not run. Fix the error first |

In a script, do not treat `2` as a pass. Keep it for a person to sign off.

### 2. After you deploy

The check above predicts. This shows what your site really serves, so look at the type as well as the action.

```sh
READER='Claude-User/1.0'
for TYPE in text/html text/markdown; do
  curl -s "$SITE/products" -A "$READER" -H "Accept: $TYPE" -w '\n%{content_type}\n' | grep -E 'action="/api/availability"|Query template|^text/'
done
# text/html: the form, then text/html; charset=utf-8
# text/markdown: the query template, then text/markdown; charset=utf-8 (or the same as above if Markdown is off)

curl -s "$SITE/products" -A 'Mozilla/5.0 Chrome/131' | grep -c 'action="/api/availability"'     # 0: a browser gets your own page
```

Then call your lookup, and read the confirmation page as a reader would.

```sh
curl -s "$SITE/api/availability?sku=desk&store=north" -A "$READER"     # available, with a link to your site
curl -s "$SITE/api/availability?sku=desk&store=south" -A "$READER"     # unavailable, without a link
curl -s "$SITE/api/availability?sku=lamp&store=north" -A "$READER"     # invalid, without a link

# Reading the confirmation page must place no hold, even with the answer in the address
curl -s "$SITE/hold?sku=desk&store=north" -A "$READER"
curl -s "$SITE/hold?sku=desk&store=north&consent=yes" -A "$READER"
```

### 3. In a browser

Open the link from the lookup. After each step, look at your bookings and your conversion count.

- [ ] The page says what will be held, for how long and at what cost. The box is empty.
- [ ] Leaving the page or pressing Confirm with the box empty creates no hold or conversion.
- [ ] The server rejects an unchecked form even if you remove `required` in developer tools.
- [ ] A booking failure displays an error and records no conversion.
- [ ] Simulate losing the reply after the booking is saved. The buyer can recover the result with the same key. You see one booking and one conversion.
- [ ] Ticking the box and double-clicking Confirm creates one hold and one conversion.
- [ ] Reloading the result and resending the form leaves both counts unchanged.

## What the numbers mean

With [action events](../analytics/README.md#action-events) on, Marque records an `exposure`. Your site records `invocation`, `outcome` and `conversion`.

To see all four in [PostHog](../analytics/POSTHOG.md#from-aws-through-sqs), send the site's events to the same project using `createPostHogSink` and the same site ID. If you use the AWS queue instead, give your publisher its own `sqs:SendMessage` permission on that queue and use [`createSqsQueue` with `createQueueSink`](../analytics/QUEUE.md#aws-sqs-and-sns). Choose one path for each event.

- **Treat these as four separate counts.** Someone can confirm without any reader before them, and one page can be read many times. Dividing one count by another does not give a conversion rate.
- **A conversion never names a reader.** Record it with `reader: null`. Do not add the reader or an ID to the link to join the stages.
- **Nothing private goes in.** Leave out the item, the key, addresses, and anything about the person.
- **Analytics comes last.** If it fails, the hold still stands.

## The same checks, offline

```sh
node --test integration/action-handoff.test.mjs
```

[The test](action-handoff.test.mjs) runs the whole path in one process. It needs no cloud account, browser or real order, so it does not replace the checks above.

| Part | In the test |
| --- | --- |
| CloudFront function, Lambda handler, core, analytics | Marque's real code |
| CloudFront itself, the reader, the browser, the booking system | Simulated |
| Lookup, confirmation page, keys, conversion | [A small made-up shop](fixtures/action-handoff-site.mjs). On your site, this is all yours to build and check. The shop keeps its keys in memory. Yours needs a database |
