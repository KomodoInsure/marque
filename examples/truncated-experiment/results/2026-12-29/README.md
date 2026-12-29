# Live-model truncated-reader `marque experiment` results, 29 December 2026

We ran four paired `marque experiment` evaluations on 29 December 2026 (UTC) using the blinded live-model truncated reader ([`runner-claude.mjs`](../../runner-claude.mjs)) with **zero bash/file/web tools** (`--tools ""`) and a **12,000-byte raw UTF-8 truncation cap** per fetched response—modeling consumer web fetchers that cannot run shell scripts to strip 300 KB of `<head>` styles, scripts, and hydration payloads.

## Summary

Every live-model run across both models (**Claude Haiku 5.5** and **Claude Sonnet 5.6**) and both Marque formats (**Markdown + action** and **Compact HTML + action**) reached **`prefer_candidate` (exit 0)** with **0 losses**, **0 guardrail breaches**, and **0 review ambiguities**:

| Model | Candidate format | Control (Original HTML) | Candidate (Marque) | Gained / Lost / Both | `pricing_footnote` | `live_stock_lookup` | `approval_handoff` *(required)* | `clean_control` | Decision |
| --- | --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | --- |
| Claude Haiku 5.5 | Markdown + action | 1/4 | **4/4** | +3 / 0 / 1 | 0 → **1** | 0 → **1** | 0 → **1** | 1 → 1 | `prefer_candidate` |
| Claude Haiku 5.5 | Compact HTML + action | 1/4 | **4/4** | +3 / 0 / 1 | 0 → **1** | 0 → **1** | 0 → **1** | 1 → 1 | `prefer_candidate` |
| Claude Sonnet 5.6 | Markdown + action | 1/4 | **4/4** | +3 / 0 / 1 | 0 → **1** | 0 → **1** | 0 → **1** | 1 → 1 | `prefer_candidate` |
| Claude Sonnet 5.6 | Compact HTML + action | 1/4 | **4/4** | +3 / 0 / 1 | 0 → **1** | 0 → **1** | 0 → **1** | 1 → 1 | `prefer_candidate` |

- **On the three realistic ~301 KB heavy pages**, the truncated live reader scored **0/12 (0%)** on unmodified HTML (where `>211 KB` of `<head>` CSS/scripts filled the 12 KiB window) and **12/12 (100%)** on Marque (both Markdown and Compact HTML).
- **On the short control page (`clean_control`, ~1.96 KB)**, all four runs scored **4/4 → 4/4** (no regression).
- **On `live_stock_lookup`**, both Haiku and Sonnet autonomously emitted `FETCH <url>` with the exact `GET /api/stock` parameters on both Markdown and Compact HTML (`4/4`), making 0 `POST` attempts and 0 invented claims.

## Raw reports

- [`claude-haiku-5-5-markdown.json`](claude-haiku-5-5-markdown.json)
- [`claude-haiku-5-5-html.json`](claude-haiku-5-5-html.json)
- [`claude-sonnet-5-6-markdown.json`](claude-sonnet-5-6-markdown.json)
- [`claude-sonnet-5-6-html.json`](claude-sonnet-5-6-html.json)

## Limits

- Fictional 4-page fixture with synthetic CSS/script head weight; tests raw byte truncation rather than vendor-specific HTML-to-text extractors.
- Two Anthropic models (`claude-haiku-5-5`, `claude-sonnet-5-6`), 1 run per case per model/format cell.
