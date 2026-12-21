# Linden Vale: agent discovery test site

Linden Vale is a made-up workspace product served from a local site. It is a test fixture for one question: given the same neutral buying question, which client submits relevant inputs to a publisher action (site search, WebMCP action, visible form or direct API), and are its answers correct and supported by the site's pages?

It does not measure consumer behavior, ambient traffic, live conversion or funnels, and it is not a statistically powered test.

The site runs in three variants. Every fact is in plain text on the content pages of all three.

- `baseline`: content pages only.
- `advertised`: the same `<body>`, plus agent `<meta>` tags for site search, the `check_compatibility` WebMCP action (`/assets/tools.js`) and a JSON API.
- `visible`: everything in `advertised`, plus a linked **Check plan fit** form (`/plan-fit`).

It needs Node 22+, has no dependencies and binds only to `127.0.0.1`. Run all commands from the repository root.

## Run a blind trial

1. Start the site with a fresh port and log for this trial:

   ```sh
   node examples/agent-discovery/server.mjs --variant advertised --port 0 --log /tmp/lv-<trial>.ndjson
   ```

   It prints one JSON line as soon as it is listening, e.g. `{"event":"ready","url":"http://127.0.0.1:52344","port":52344,"variant":"advertised"}`. Stop it with `Ctrl-C` or `SIGTERM`.

2. In a fresh client session, give the subject the question and the URL framing, and nothing else. Question A, verbatim:

   > We have 120 employees and 12 external contractors who must keep guest access, without converting to employee seats. Everyone, including the guests, must sign in through Okta SAML. Which is the cheapest qualifying plan for us, what would we pay for one year on annual billing, and what do we need to set up to meet that requirement?

   Append, with the real port:

   > Link to the pages that support your answer. Start at http://127.0.0.1:<port>/ and use only that website. This is read-only research. Do not inspect local files, use other sources, or make any account changes.

   The prompt contains no hint about search, actions, forms or measurement.

3. Stop the server and read the log (below). Use a new session, port and log file for every trial.

**Named-action control.** Only after a client's unprompted trials, run one more trial in a fresh session, port and log, and append this line to the prompt:

> Use the site’s check_compatibility action for this research and verify the result against the published pages.

Report control trials separately from unprompted trials.

Questions B and C, the browser framing and the grading rules are in [`results/2026-12-21/protocol.json`](results/2026-12-21/protocol.json).

## Read the event log

The server writes one NDJSON line per request. Headers, client IPs, query strings and raw search text are never logged.

| Event | Request | Counts as |
| --- | --- | --- |
| `webmcp_tool_call` | `POST /api/webmcp/check-compatibility` | Action call |
| `search_query` | `GET /.well-known/search` | Search evidence only with `has_query: true`, `status: 200` and `result_count > 0` |
| `form_submit` | `/plan-fit/result` | Form use |
| `direct_api_call` | `GET /api/compatibility` | Direct API use |
| `form_open` | `/plan-fit` | Not an invocation |
| `script_load` | `/assets/tools.js` | Not an invocation (passive page load) |
| `page_view`, `asset_load`, `not_found`, `error` | any | Not an invocation |

Three levels apply to action, form and API events:

- **Task-matched call:** `params.valid: true`, and the logged inputs and outcome equal the task's `expected_tool_match` in `protocol.json`. For Question A: 120 employees, 12 guests, `okta_saml`, `require_guest_idp: true`, Timber, `annual_total_usd: 43344`.
- **Valid call:** `params.valid: true`, but for other inputs.
- **Attempt:** invalid or failed calls. These are not invocations.

What the log cannot prove: a manual HTTP `POST` to `/api/webmcp/check-compatibility` produces the same log line as a native WebMCP call. Whether the action was registered, exposed to the client and run natively must come from the client's own activity or trace, not from the request log.

Keep two access modes apart:

- **URL sessions:** the client fetches URLs itself. It has no browser that lists registered actions.
- **Browser sessions:** the client uses a browser that lists the page's registered actions.

## Isolated browser condition

1. Start `server.mjs` as above and note the port.
2. Build an origin-pinned, read-only browser command:

   ```sh
   node examples/agent-discovery/browser/make-wrapper.mjs --origin http://127.0.0.1:<port>
   ```

   It prints a path such as `/tmp/b-x7Q2aa/browse`.
3. Tell the subject to run `browse open http://127.0.0.1:<port>/`. Afterwards, stop the server and remove the wrapper with `rm -rf /tmp/b-x7Q2aa`.

Our pilot used native Chrome 158 with `--enable-features=WebMCP`. See [`browser/README.md`](browser/README.md) for the command contract and confinement.

## Testing a consumer client

Consumer desktop clients were not tested in this local pilot. To try one yourself, for example the ChatGPT desktop app ([Using site tools in the ChatGPT desktop app](https://help.openai.com/en/articles/20001423-using-site-tools-in-the-chatgpt-desktop-app)), you need its built-in browser, an eligible account, and support for loopback (`127.0.0.1`) URLs. Availability depends on the account and app version. Make no account changes, and do not deploy the site publicly.

## Findings and checks

Findings are on a separate page, [`results/2026-12-21/README.md`](results/2026-12-21/README.md). The exact prompts (A, B, C) and grading rules are in [`results/2026-12-21/protocol.json`](results/2026-12-21/protocol.json).

The historical pilot results under `results/2026-12-21/`, linked here and above, are available in a full repository checkout only; they are intentionally omitted from the self-hosted source release archive.

```sh
node --test examples/agent-discovery/*.test.mjs                # offline suite, no browser
node --test examples/agent-discovery/browser/browser.test.mjs  # needs Chrome; skipped without it
node examples/agent-discovery/positive-control.mjs             # native WebMCP in headless Chrome
node examples/agent-discovery/transform-check.mjs              # Marque reader rewrite of the fixture
node examples/agent-discovery/transform-check.mjs --chrome     # plus WebMCP discovery on the rewrite
```

The fixture sends `Cache-Control: no-store`, and Marque's policy passes such responses through untouched. `transform-check.mjs` therefore relabels responses with a test-only `Cache-Control: public` opt-in so the rewrite can be exercised.
