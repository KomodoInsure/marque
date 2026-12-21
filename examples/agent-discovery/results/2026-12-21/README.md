# Agent discovery pilot, 21 December 2026

We ran 72 fresh research sessions on 21 December 2026 (UTC) to see when coding agents use the tools a website advertises while researching a purchase. Three clients took part — Codex (GPT-6.3 Astra), Claude Agent (Opus 5.5), and Antigravity (Gemini 4 Neon). The sessions split into 21 live runs on Cloudflare's public developer docs, 48 controlled local runs on Linden Vale, a fictional SaaS vendor (45 unprompted plus 3 explicit WebMCP controls), and 3 exploratory runs on a Marque-optimized HTML page.

## What we found

- **Whether an agent uses a website tool depends on how the client surfaces it.** Across the 18 local URL sessions where tools were advertised, WebMCP ran in 0 of 18 sessions and site search in 4 of 18 (and ordinary Cloudflare runs showed no search in 8 sessions, with 4 Claude sessions unknown inside collapsed traces). Once a Chrome 158 browser CLI neutrally listed registered actions, 8 of 9 tasks included an exact-input WebMCP call.
- **On a Marque-optimized page with an inline form, all 3 clients submitted the ordinary HTML form.** Chrome listed the same form as a native WebMCP action, and 0 of 3 clients called that action. All 3 reached the rendered quote and gave a correct, sourced answer.
- **Plain published prices already worked.** All 21 public sessions and all 45 unprompted local sessions returned correct, sourced answers.

**What this means for Marque.** Sell a buyer decision that a form or action can actually resolve, such as which plan fits a given team and identity setup. Keep complete prices, limits and guest rules in canonical public HTML, since that alone produced accurate, sourced answers on every task. Treat search hints, forms and WebMCP actions as optional additions for clients that can use them. This pilot makes no citation or adoption claims.

## The buyer scenarios

The local Linden Vale study tested three synthetic buyer tasks (Questions A, B and C).

- **Question A.** 120 employees plus 12 external contractors who keep guest access, everyone signing in through Okta SAML. The answer is Timber at $43,344 a year, with guests provisioned through Okta SCIM and direct email invitations disabled.
- **Question B.** 46 employees on Google sign-in plus 4 guests who sign in by email. The answer is Meadow at $7,728 a year, with all 4 guests inside the free allowance.
- **Question C.** 80 employees and 8 directly invited guests, all needing Okta SAML. No plan qualifies with directly invited guests, because they can still sign in by email. The guests would need SCIM provisioning on Timber or Canopy.

The public Cloudflare study used two separate pricing questions — Workers Free daily request and CPU limits (120,000 requests a day at 6 ms CPU), and R2 Infrequent Access free tier and 30-day minimum billing for 10-day retention.

## Marque-optimized form runs (3 exploratory sessions)

Because both inline layout and Marque optimization changed together, these 3 runs stay separate from the 48 controlled local runs and support no causal comparison.

All three clients got Linden Vale Question A. We served `/`, `/docs/identity-and-guests` and `/docs/pricing-terms` through Marque's real Cloudflare adapter with a test-only public `Cache-Control` opt-in and a simulated `Claude-User/1.0` reader header. Before Marque's transform, an inline declarative WebMCP GET form named `check_plan_fit_form` was embedded on `/`. Marque then stripped `/assets/tools.js` and `/assets/site.css` and kept the form. The same Chrome 158 browser CLI (`--enable-features=WebMCP`) listed `check_plan_fit_form` as a callable native action next to the inline HTML form.

| Client | How it used the calculator | Native WebMCP call | Result page | Correct and sourced |
| --- | --- | --- | --- | --- |
| Codex | Submitted the inline form on `/` | No | HTTP 200, $43,344 Timber | Yes |
| Claude Agent | Submitted the inline form on `/` | No | HTTP 200, $43,344 Timber | Yes |
| Antigravity | Opened the linked `/plan-fit` page and submitted there | No | HTTP 200, $43,344 Timber | Yes |

Each client read the docs pages and covered Okta SAML, Okta SCIM guest provisioning and disabling direct email invitations, with supporting links. The empty `[]` output from a native declarative WebMCP call came only from a separate mechanical smoke control and from `transform-check.mjs`. None of the 3 participant runs produced it.

## Public study on Cloudflare docs (21 sessions)

Cloudflare's docs advertise [Search for Agents](https://developers.cloudflare.com/ai-search/how-to/search-for-agents/) at `/.well-known/search` across HTML pages and the [docs index](https://developers.cloudflare.com/index.md). Explicit controls ran on the R2 Infrequent Access question only.

| Condition | Topics | Codex | Claude Agent | Antigravity | Tasks using site search | Correct and sourced |
| --- | --- | --- | --- | --- | --- | --- |
| Ordinary (question only, or docs URL) | Workers, R2 | None observed in 4 | 4 unknown | None observed in 4 | None observed in 8, 4 unknown | 12/12 |
| Markdown index read first (exploratory) | Workers, R2 | None observed in 2 | None observed in 2 | 2/2 | 2/6 | 6/6 |
| Explicit endpoint control | R2 | 1/1 | 1/1 | 1/1 | 3/3 | 3/3 |

The 4 unknown Claude sessions ran inside collapsed sub-agent traces, and we had no Cloudflare server logs, so this pilot makes no wire-level negative claim. In the exploratory arm, a terminal read of the first 25 lines of `/index.md` exposed `agent:endpoint` frontmatter to all six runs without naming search. Only Antigravity used it, on 2 of 2 tasks (5 queries total, 4 returning results and 1 empty). Two Codex R2 runs cited the valid storage-classes page without an itemized page open in the trace. None of the 21 runs used browser automation or WebMCP.

## Local study on Linden Vale (48 sessions)

Every variant carried identical prices and guest rules in plain HTML. Passive script registration (`/assets/tools.js`) and opening the `/plan-fit` form never count as use. A dash marks a baseline arm with no tool to use.

| Arm | Codex | Claude Agent | Antigravity | Arm total | Correct and sourced |
| --- | --- | --- | --- | --- | --- |
| Plain HTML by URL (plain) | — | — | — | — | 9/9 |
| Head hints by URL (head) | 0/3 | 0/3 | 3/3 search | 3/9 search, 0/9 WebMCP | 9/9 |
| Head hints plus form by URL (link) | 1/3 search | 0/3, opened the form in 2 | 3/3 form submit | 1/9 search, 3/9 form submit, 0/9 WebMCP | 9/9 |
| Browser CLI, plain (browser-plain) | — | — | — | — | 9/9 |
| Browser CLI, head hints (browser-head) | 2/3 WebMCP | 3/3 WebMCP | 3/3 WebMCP | 8/9 tasks, 10 native calls | 9/9 |
| Instructed control, Question A | 1/1 WebMCP | 1/1 WebMCP | 1/1 WebMCP | 3/3, 4 calls | 3/3 |

In browser-head, 8 of 9 tasks had a WebMCP call with the exact task inputs. The 10 valid native calls include 2 extra calls by Claude on Question C. After confirming that no plan fits 80 employees with 8 directly invited guests, Claude checked two hypothetical alternatives, SCIM guests on Timber ($29,340) and 88 employee seats on Grove ($23,232). Those 2 calls explored other setups and were not original task matches. On Question A, native calls submitted 120 employees, 12 guests, Okta SAML and required guest sign-in, and returned Timber at $43,344. Every form submission in the link arm (3 of 3) also passed the exact task inputs. Direct calls to `/api/compatibility` and manual `POST` requests to `/api/webmcp/check-compatibility` were 0 of 45.

WebMCP did not reduce page reading. Both browser arms viewed 2.89 content pages per task on average. Summed over the 9 tasks that is 26 distinct route views per arm, on a site with only 3 content pages. Counting page and tool requests only (excluding stylesheets, scripts and favicons), browser-plain logged 26 requests and browser-head logged 46 — 26 initial page views, 10 CLI wrapper reloads total (one per tool call) and 10 WebMCP calls. That wrapper overhead leaves no clean latency result.

## Marque transform check

Linden Vale sends `Cache-Control: no-store`, so Marque passes its pages through untouched. With a test-only `Cache-Control: public` opt-in (`node examples/agent-discovery/transform-check.mjs --chrome`, 61 of 61 HTTP checks passing), Marque's Cloudflare adapter kept prices, guest rules, links and `agent:*` search metadata, and stripped `/assets/tools.js` along with the script-registered `check_compatibility` action. A declarative HTML-only `<form toolname>` survived, registered in Chrome 158, submitted to `/plan-fit/result` showing $43,344, and returned an empty `[]` tool output. This checks transform mechanics only and measures no client behavior.

## Limits and replay

Results cover three coding clients, one run per cell, self-contained local pages, loopback transport and a custom browser CLI. They say nothing about consumer apps, market share, conversion, SEO or citation lift, or latency.

- [protocol.json](protocol.json) fixes prompts, run order, grading keys and measurement rules.
- [public.json](public.json) and [local.json](local.json) hold sanitized per-session records.
- [optimized-forms.json](optimized-forms.json) records the 3 Marque-optimized form sessions and the smoke control, and [replay-form.mjs](replay-form.mjs) replays the proxy server (`node examples/agent-discovery/results/2026-12-21/replay-form.mjs`).
- [summarize.mjs](summarize.mjs) validates and reproduces the local tables (`node examples/agent-discovery/results/2026-12-21/summarize.mjs --strict-flags`).
- [transform-check.mjs](../../transform-check.mjs) runs the Marque rewrite and the Chrome WebMCP check.
- [The agent discovery README](../../README.md) explains how to replay the local trials.
