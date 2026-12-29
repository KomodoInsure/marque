# Agent simulations, 29 December 2026

We re-ran all 145 blind research sessions on 29 December 2026 (UTC) against current Marque (commit `c221a84`), after four changes shipped since the [25 December 2026 baseline](../2026-12-25/README.md) (`93e348b`):

1. Top-of-page placement for configured actions in both formats (`9e6baab`).
2. Visible plain-text action instructions in compact HTML ending with the full URL and allowed values (`9e6baab`, `5c1613a`).
3. Opening `<!-- Start of actions -->` wrapper around leading Markdown actions (`132d652`).
4. Plain-paragraph Markdown action metadata lines without leading `- ` bullets (`ff3978e`).

Two models took part, Claude Sonnet 5.6 (87 sessions) and Claude Haiku 5.5 (58), both in headless Claude Code, using seed `2026-12-29`. All 145 planned sessions finished on the first try with 0 flags and 0 refused commands ($7.40 at list price).

## What changed vs. 25 December (`93e348b`)

- **Compact HTML + action jumped from 12/20 (60%) to 20/20 (100%) exact-input calls.** On 25 December, 8 of 20 sessions stripped HTML tags and never saw `<form action="/api/...">` (`pricing` 2/5, `compliance` 1/5, `hidden` 4/5). With visible plain-text full-URL instructions, **20 of 20** sessions saw the endpoint (`0` missed) and **20 of 20** called it with the task's exact inputs (`5/5` on every site).
- **Compact HTML + action also cut Sonnet's token usage and turns.** Median Sonnet total input tokens dropped from 103,741 (original HTML) to **58,117 (-44%)** and median turns from 7 to **4**.
- **Un-bulleted Markdown actions eliminated `- ` bullet-stripping losses, and surfaced a new `sed` pattern on `compliance`.** Zero sessions lost the endpoint to bullet stripping. On `inventory`, `pricing`, and `hidden`, Markdown + action achieved **100%** exact calls (`20/20` across all `inventory` wording arms; `5/5` on `pricing`; `5/5` on `hidden`). On `compliance`, 7 Haiku sessions ran `sed -n '/^# /,$p'` (or `awk '/^# /{f=1} f'`) on `/plans` to skip navigation links above the `# ` heading, which also skipped the leading `## Actions` block placed above `# `. All 7 still answered correctly from the docs pages (`5/5`).
- **Markdown + action delivered the lowest tokens, turns, and cost for both models:**
  - Sonnet 5.6: **103,741 → 53,556** total input tokens (**-48.4%**), turns **7 → 4**, list cost **$0.094 → $0.065 (-31%)**.
  - Haiku 5.5: **122,688 → 50,019** total input tokens (**-59.2%**), turns **8.5 → 4**, list cost **$0.007 → $0.003 (-57%)**.
- **Configured actions remained decisive on dynamic data (`10/10` vs `0/10`, Holm-adjusted `p < 0.001`)** and again resolved the CSS-hidden retired prices on `hidden` (`5/5` with action vs `0/5` Markdown without action, `5/5` when cleaned).

## Outcomes by format (main arm)

Five sessions per cell (3 Sonnet 5.6, 2 Haiku 5.5).

| Site | Original HTML | Compact HTML | Markdown | Compact HTML + action | Markdown + action |
| --- | --- | --- | --- | --- | --- |
| `pricing` | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 |
| `inventory` | 5/5 | 0/5 | 0/5 | 5/5 | 5/5 |
| `compliance` | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 |
| `hidden` | 5/5 | 4/5 | 0/5 | 5/5 | 5/5 |

## Exact-input action calls (main arm)

| Format | `pricing` | `inventory` | `compliance` | `hidden` | All (Dec 29) | vs. Dec 25 (`93e348b`) |
| --- | --- | --- | --- | --- | --- | --- |
| Compact HTML + action | 5/5 | 5/5 | 5/5 | 5/5 | **20/20 (100%)** | 12/20 (60%) |
| Markdown + action | 5/5 | 5/5 | 3/5 | 5/5 | **18/20 (90%)** | 20/20 (100%) |
| Original HTML (inline script) | 0/5 | 5/5 | 0/5 | 2/5 | **7/20 (35%)** | 7/20 (35%) |

### First call exact, by whether the endpoint reached the agent (all arms)

| Format | Reached | Not reached |
| --- | --- | --- |
| Compact HTML + action | 18/20 *(20/20 called exact overall)* | **0/0** *(was 0/8)* |
| Markdown + action | 42/43 | 0/7 *(all 7 Haiku `sed -n '/^# /,$p'` on `compliance`)* |
| Original HTML | 9/9 | 1/16 |

## Medians by model and format

| Model | Format | Bytes downloaded | Turns | New input tokens | All input tokens | List price |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Sonnet 5.6 | Original HTML | 1,756,662 | 7 | 15,019 | 103,741 | $0.094 |
| | Compact HTML | 281,167 | 5 | 17,435 | 96,731 | $0.094 |
| | Markdown | 32,794 | 5.5 | 14,261 | 75,639 | $0.078 |
| | Compact HTML + action | 210,797 | 4 | 14,495 | 58,117 | $0.081 |
| | Markdown + action | 18,477 | 4 | 12,115 | 53,556 | $0.065 |
| Haiku 5.5 | Original HTML | 1,431,984 | 8.5 | 19,677 | 122,688 | $0.007 |
| | Compact HTML | 234,544 | 6.5 | 15,439 | 101,196 | $0.006 |
| | Markdown | 22,501 | 3.5 | 11,565 | 42,092 | $0.004 |
| | Compact HTML + action | 163,054 | 5.5 | 17,763 | 88,563 | $0.005 |
| | Markdown + action | 17,464 | 4 | 12,142 | 50,019 | $0.003 |

## Replay

```sh
node examples/agent-simulations/summarize.mjs examples/agent-simulations/results/2026-12-29
```
