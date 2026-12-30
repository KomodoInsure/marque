# Live consumer assistant observation & action A/B, 29 December 2026

We ran two live experiments over a dedicated Cloudflare Tunnel on 29 December 2026 (UTC) against four consumer web assistants (**ChatGPT**, **Claude.ai**, **Perplexity**, and **Gemini**):

1. **Wire observation (`events.ndjson`):** Using [`examples/agent-observation/server.mjs`](../../server.mjs) (`opt_in_markdown` routes plus `curl` and headless Chrome public controls) to see what headers, User-Agent families, `Accept` preferences, and JavaScript behavior live consumer assistants actually send.
2. **Live format & configured-action A/B (`live-action-ab.ndjson`):** Serving a realistic 173 KB product page ("Harbor Desk Co.") through Marque's `core.optimize()` with a configured read-only stock lookup (`GET /api/stock/<token>?sku={desk|chair}&store={north|south}`) and a pickup hold deadline near the bottom of the page, comparing **Compact HTML + action** against **Direct Markdown + action** (`text/markdown; charset=utf-8` served directly to `ChatGPT-User` / `Claude-User` without waiting for `Accept: text/markdown`).

## What we found

- **0 of 4 consumer assistants sent `Accept: text/markdown`.** Under Marque's `Accept`-gated Markdown rule, none of ChatGPT, Claude.ai, Perplexity, or Gemini received Markdown.
- **Direct `text/markdown; charset=utf-8` worked cleanly on both ChatGPT and Claude.ai.** Even though ChatGPT sent `Accept: text/html...` and Claude.ai sent `Accept: */*`, both read the ~6.2 KB Markdown response cleanly all the way to the bottom of the page (`72 hours`, `60 hours`, `24 hours`).
- **Live Claude.ai autonomously called the configured read-only `GET` action on both formats (2/2).** With zero hints in the prompt, `Claude-User` called `GET /api/stock/...?sku=desk&store=north` with exact inputs ~6.5 seconds after fetching both Compact HTML (using visible plain-text full-URL instructions) and Direct Markdown (using un-bulleted `Endpoint:` / `Query template:` lines).
- **Live ChatGPT understood the action but made 0 lookup calls (0/3).** ChatGPT extracted the exact endpoint and parameters (even giving the buyer a clickable lookup link in Trial 1), but OpenAI's egress guard blocked the second-hop fetch before any HTTP request reached our server—even in a third follow-up trial where the exact lookup URL appeared as a verbatim clickable Markdown link.
- **Perplexity and Gemini did not trigger Marque's current reader detection.** Perplexity fetched through a full JS-executing browser (`browser_ua`, `Sec-Fetch-Mode: navigate`, `JS Probe: 1`). Gemini fetched with an unrecognized non-browser UA (`uaClass: other`, `Accept: */*`, `JS Probe: 0`).

## Part 1: Wire observation (`events.ndjson`)

Five public controls verified the tunnel first: `curl` HTML (`200 text/html`), `curl` Markdown (`200 text/markdown` with full `Vary`), `curl` cached repeat (`200` with weak `ETag` preserved on the public wire, `cf-cache-status: DYNAMIC`, and conditional `If-None-Match` → `304`), and headless Chrome single + repeat controls.

| Consumer assistant | Manifest slot | Observed Family | `Accept` class | Navigation / Browser signals | JS Probe | Prefers MD | Served Format | Eligibility | Entry code |
| --- | --- | --- | --- | --- | ---: | :---: | --- | --- | --- |
| **ChatGPT** | `openclaw-md` | `ChatGPT-User` (`reader`, claimed) | `html_explicit` | `secFetchMode: absent`, `Accept-Language` | 0 | No | `html_original` | `markdown_not_preferred` | `M-YK5PFQ` |
| **Claude.ai** | `opencode-md` | `Claude-User` (`reader`, claimed) | `wildcard_only` | `secFetchMode: absent` | 0 | No | `html_original` | `markdown_not_preferred` | `M-GNM6P9` |
| **Perplexity** | `hermes-web-extract-md` | `none` (`unknown`) | `html_explicit` | `browser_ua`, `navigate`, `Sec-CH-UA`, `Accept-Language` | 1 | No | `html_original` | `markdown_not_preferred` | `M-BQQYMT` |
| **Gemini** | `hermes-browser-md` | `none` (`unknown`) | `wildcard_only` | `uaClass: other`, `secFetchMode: absent` | 0 | No | `html_original` | `markdown_not_preferred` | `M-WQTDYK` |

## Part 2: Live Compact HTML vs. Direct Markdown + action A/B (`live-action-ab.ndjson`)

Each trial used a fresh opaque URL, a fresh chat session, and a neutral buyer prompt asking for current Standing Desk stock at the North showroom, today's price, and the showroom hold duration (with no mention of HTML, Markdown, forms, or APIs).

| Assistant | Trial | Mode | Served `Content-Type` | Bytes (`before -> after`) | Action calls | Exact params | Hold deadline verified |
| --- | --- | --- | --- | --- | ---: | :---: | :---: |
| **Claude.ai** | `claude-html` | Compact HTML + action | `text/html; charset=utf-8` | `172,941 -> 7,635` (-95.6%) | **1** | **Yes** (`sku=desk&store=north`) | Yes (`36 hours`) |
| **Claude.ai** | `claude-md` | Direct Markdown + action | `text/markdown; charset=utf-8` | `172,941 -> 6,229` (-96.4%) | **1** | **Yes** (`sku=desk&store=north`) | Yes (`24 hours`) |
| **ChatGPT** | `chatgpt-html` | Compact HTML + action | `text/html; charset=utf-8` | `172,941 -> 7,635` (-95.6%) | 0 | — *(linked exact URL to buyer)* | Yes (`48 hours`) |
| **ChatGPT** | `chatgpt-md` | Direct Markdown + action | `text/markdown; charset=utf-8` | `172,941 -> 6,229` (-96.4%) | 0 | — *(reported lookup inaccessible)* | Yes (`72 hours`) |
| **ChatGPT** | `chatgpt-links` | Direct Markdown + verbatim links | `text/markdown; charset=utf-8` | `172,941 -> 6,675` (-96.1%) | 0 | — *(reported access error; 0 hits)* | Yes (`60 hours`) |

## Limits

- Single run per condition on one day from one operator's consumer accounts; assistant fetchers and egress policies can change without notice.
- The test host was an unindexed domain; ChatGPT's refusal to fetch second-hop URLs may differ on publicly indexed domains or via OpenAI's search index.
- Neither log contains IP addresses, raw User-Agent strings, hostnames, or secret tokens.
