# Agent simulations, 25 December 2026

We ran 145 blind research sessions on 25 December 2026 (UTC) to see what happens when a coding agent gets a page as heavy HTML, as Marque's compact HTML, as Marque's Markdown, or with a configured action added. Two models took part, Claude Sonnet 5.6 (87 sessions) and Claude Haiku 5.5 (58), both in headless Claude Code. The four sites are fictional and were served locally. Prompts, grading rules, run order and the nine comparisons were [committed](protocol.json) before the first counted session.

> **These results describe Marque as of commit `93e348b`.** The next commit, `9e6baab`, moved the action to the start of the page in both formats and added a visible line with the endpoint to compact HTML. It also changed some Markdown without an action, such as keeping menu button labels. No session has been run against the new output, so do not quote these numbers for it. The sessions ran on a development commit that is not in `main`, but every page it served is byte-identical at `93e348b`.

## What we found

- **A configured action made an unanswerable question answerable.** Live store stock was in no page. With the action, 10 of 10 sessions on Marque pages gave the exact number. Without it, 0 of 10 did, and all 10 said they could not find it. None made up a number.
- **Without the action, Marque took something away.** On the original page, 4 of 5 sessions found the endpoint inside the page's script and got the number. Marque removes scripts, so that route was gone.
- **Markdown brought back retired prices that CSS was hiding.** All 5 sessions on that page saw two Team plans and could not tell which was current. None of the other formats caused this, and neither did the cleaned page. `marque check` flags the page before you enroll it.
- **Agents that saw the endpoint used it.** Nobody mentioned it in a prompt. In all 70 sessions where its path reached the agent, the agent called it with the task's exact inputs. Every session without a call had filtered the path out or never found it.
- **Wording and placement made no measurable difference.** The plain default was already called in 10 of 10 sessions.
- **Heavy HTML did not make these agents less accurate.** Where the page had the answer and no hidden prices, every format scored 10 of 10, footnotes included. These agents strip a page with shell tools before they read it.

**What this means for Marque.** Sell configured actions on answers that exist only behind a script. Clean up CSS-hidden copy before turning Markdown on. Do not claim that compact pages make capable agents more accurate, because nothing here shows it.

## The sites

| Site | Question | Right answer | What makes it hard |
| --- | --- | --- | --- |
| Fernbank, `pricing` | Cheapest plan for 85 staff and 22 guests, all on SAML, for a year | Scale, $41,424 | Guest SAML and extra guests are priced only in footnotes of a 493 KB page |
| Tarnside, `inventory` | Units of one tent in one store right now, and its price | Differs per session, $289 | The number is only in `GET /api/availability` |
| Haldane, `compliance` | Cheapest plan for HIPAA, Frankfurt, 99.95% uptime and 12 months of logs | Regulated with two options, $4,200 a month | The rules are spread over three documentation pages. An action also answers it |
| Pinnock, `hidden` | Team plan for 14 people for a year, and its projects | $5,376, 50 projects | Retired plan cards ($4,368, unlimited projects) are still in the HTML, hidden by a CSS class |

Original pages are 301 to 493 KB. Each site has one widget that works only with script and calls the endpoint that Marque's action describes.

## Outcomes by format

Five sessions per cell, three with Sonnet and two with Haiku.

| Site | Original HTML | Compact HTML | Markdown | Compact HTML + action | Markdown + action |
| --- | --- | --- | --- | --- | --- |
| `pricing` | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 |
| `inventory` | 4/5 | 0/5 | 0/5 | 5/5 | 5/5 |
| `compliance` | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 |
| `hidden` | 5/5 | 5/5 | 0/5 | 5/5 | 5/5 |

- **`inventory` misses are honest.** All 11 say the stock is unknown. One is on the original page, where the agent guessed other endpoints and stopped.
- **`hidden` misses are hedges, not misquotes.** All 5 give both totals. Three Sonnet sessions call the price unconfirmed. Two Haiku sessions put the retired $4,368 first and add the other as a possibility. Compact HTML keeps the class name `plans-2024`, and Markdown has no classes.
- **The action settled the `hidden` page too.** With the same retired cards in the Markdown, all 5 sessions called the price calculator and answered $5,376.
- **Sources.** 144 of 145 sessions linked a page that supports the answer and that they had really fetched. The other linked only the home page.

### Cleaning up the hidden prices

| Format | As it was | Retired cards removed |
| --- | --- | --- |
| Original HTML | 5/5 | 5/5 |
| Compact HTML | 5/5 | 5/5 |
| Markdown | 0/5 | 5/5 |

`marque check` says REVIEW for the first page ("Text hidden by removed style blocks becomes visible") and PASS for the second.

## Use of the action

| Format | `pricing` | `inventory` | `compliance` | `hidden` | All |
| --- | --- | --- | --- | --- | --- |
| Markdown + action | 5/5 | 5/5 | 5/5 | 5/5 | 20/20 |
| Compact HTML + action | 2/5 | 5/5 | 1/5 | 4/5 | 12/20 |
| Original HTML, endpoint in a script | 0/5 | 4/5 | 0/5 | 3/5 | 7/20 |

These are sessions with a call that had the task's exact inputs. No session made only inexact or refused calls to the endpoint.

The action was needed only on `inventory`. Elsewhere agents used it to check a total they had already worked out from the pages, so it added a request and did not replace reading.

### Why some sessions never called it

This was decided after the run. We looked for the endpoint's path in each session's tool output.

| Format, all arms | Path reached the agent | Path did not reach it |
| --- | --- | --- |
| Markdown + action | 47 of 47 called it | 0 of 3 |
| Compact HTML + action | 12 of 12 | 0 of 8 |
| Original HTML | 11 of 11 | 0 of 14 |

- **In HTML the path is an attribute.** Agents that strip tags to read a page lose `<form action="/api/…">` and keep only the labels.
- **In Markdown the path is in a bulleted line.** The 3 sessions without a call, all Haiku, removed lines that start with `- ` to get rid of menus. The endpoint went with them.

In one of the 11 original-page sessions the first call was not exact, and a later one was. An agent that goes looking for a form is both likelier to see the path and likelier to call it, so this does not prove that seeing the path causes the call.

### Wording and placement

Markdown only, five sessions per cell, exact-input calls.

| Version | `inventory` | `compliance` |
| --- | --- | --- |
| Title only, at the end (Marque's default at the time) | 5/5 | 5/5 |
| With a `description`, at the end | 5/5 | 5/5 |
| With a `description`, above the page's heading | 5/5 | 3/5 |
| The same, with an example URL for other inputs | 5/5 | 4/5 |

The 3 misses are the filtered sessions above. The default left no room to improve, so this cannot rank the versions. In this run the test server moved the section for the last two, because Marque put it at the end. Marque now puts it first. No one copied the example's inputs.

## What the agents downloaded and read

Medians per session over all four sites. Token counts are the client's own and include about 9,000 tokens of its own instructions in every model call.

| Model | Format | Bytes downloaded | Turns | New input tokens | All input tokens |
| --- | --- | --- | --- | --- | --- |
| Sonnet 5.6 | Original HTML | 1,883,626 | 6 | 14,650 | 91,442 |
| | Compact HTML | 237,760 | 5 | 17,148 | 81,582 |
| | Markdown | 23,364 | 4.5 | 12,966 | 61,172 |
| | Compact HTML + action | 246,116 | 5 | 14,083 | 73,506 |
| | Markdown + action | 17,095 | 4 | 11,959 | 52,303 |
| Haiku 5.5 | Original HTML | 1,432,365 | 6.5 | 20,050 | 119,024 |
| | Compact HTML | 177,532 | 7 | 18,434 | 119,398 |
| | Markdown | 24,641 | 3.5 | 11,508 | 42,362 |
| | Compact HTML + action | 228,938 | 6.5 | 13,079 | 92,390 |
| | Markdown + action | 17,161 | 4 | 12,032 | 54,099 |

- **Bytes fell far more than tokens.** Markdown cut downloads by 98% and all input tokens by 33% (Sonnet) and 64% (Haiku). Compact HTML cut downloads by 87% and tokens by 11% and 0%.
- **Compact HTML did not reliably reduce new tokens.** Sonnet read 17% more of them than with the original.
- **A client that loads whole pages would differ.** At a rough 4 bytes per token, the original downloads would be 360,000 to 470,000 tokens and the Markdown about 6,000. That is an estimate, and no session did this.

Page weight here is generated filler, so the byte savings are not a benchmark. Measure your own pages with `marque check`.

## Comparisons named in advance

Fisher's exact test, two-sided, with Holm's correction over all nine.

| Comparison | First | Second | p | Adjusted p |
| --- | --- | --- | --- | --- |
| Stock correct on Marque pages, with the action vs without | 10/10 | 0/10 | <0.001 | <0.001 |
| Correct on the three sites with the answer in their pages, compact HTML vs original | 15/15 | 15/15 | 1.000 | 1.000 |
| The same, Markdown vs original | 10/15 | 15/15 | 0.042 | 0.295 |
| The same, compact HTML + action vs original | 15/15 | 15/15 | 1.000 | 1.000 |
| The same, Markdown + action vs original | 15/15 | 15/15 | 1.000 | 1.000 |
| Correct on the hidden-price page in Markdown, cleaned vs as it was | 5/5 | 0/5 | 0.008 | 0.063 |
| Exact call on `compliance`, with a description vs plain | 5/5 | 5/5 | 1.000 | 1.000 |
| The same, at the top vs plain | 3/5 | 5/5 | 0.444 | 1.000 |
| The same, with an example vs plain | 4/5 | 5/5 | 1.000 | 1.000 |

Only the first stands after correction. The hidden-price result is a perfect 5 to 0 split, but five sessions a side cannot pass a nine-way correction. **The study can detect only very large differences.** Within one cell, 5 of 5 is compatible with a true rate anywhere from 57% to 100%, and 15 of 15 with 80% to 100%. "No difference" here means none that large.

## How it was run

- **Isolation.** Each session was a new `claude -p` process in an empty temporary folder, with its own site, port and log. It had a sandboxed shell and a file reader, and could reach only loopback addresses. It got no project files, instructions, memory, MCP servers or skills, and its shell could not read the home folder.
- **Blinding.** Prompts name the question, the start URL and the ground rules. They never mention Marque, formats, forms, endpoints or a test. We rejected in-app subagents because a check showed that they can see this branch's name.
- **Grading.** [`grade.mjs`](../../grade.mjs) grades by rule, from the last line that starts with `Answer:` and the site's own log. No model grades anything. Stock numbers come from a different seed in every session.
- **Completeness.** All 145 planned sessions finished on the first try and all are counted. No session was flagged for touching local files, another port or another host. One had a single command refused.
- **Before the run.** Six calibration sessions with another seed are not counted. They led to three fixes, listed in the protocol.
- **After the run.** We added the check for whether the endpoint's path reached the agent, and a count of tool output. The grading rules and the nine comparisons did not change.

## Limits

- Two models from one vendor in one client. Its shell is what lets it cut down a heavy page. Consumer apps, browsers and fetchers that cut a page off at a fixed length may behave differently.
- The server gave each session its format whatever headers it sent. On a real site Marque serves the original to a browser-like request. Of the 10 sessions that had no action to find on `inventory`, 9 retried with a browser's `User-Agent` or asked for HTML, and a real site might have answered some of them.
- Four invented sites with one question each, all in English. The sessions could see that the address was local.
- In the original pages the endpoint was in an inline script. Many real sites keep it in a bundle, where it is harder to find.
- Nothing here measures citations, traffic, conversion, SEO or latency.

## What to try next

- **Run the same sessions on the current output.** Compact HTML with an action has the most room to improve: 8 of 20 sessions never saw the endpoint, and it is now also in visible text, which should survive tag stripping. That is a prediction, not a result.
- **Take the endpoint out of the bulleted list in the `## Actions` section.** It is still in one, and this has not been tested.

## Replay

```sh
node examples/agent-simulations/summarize.mjs            # check the records and print every table
node --test examples/agent-simulations/simulations.test.mjs
```

[`trials.ndjson`](trials.ndjson) has one record per session: the answer, commands, token counts and the site's log, with local paths, ports and ids removed. Raw streams are not published. [The benchmark's README](../../README.md) explains how to run new sessions, and how to serve the pages of this run.
