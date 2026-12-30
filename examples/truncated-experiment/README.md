# Blinded truncated-reader `marque experiment`

This harness empirically tests Marque against **consumer-style web fetchers without a bash shell**: readers that truncate each fetched HTTP response to a fixed raw byte window (`12,000` UTF-8 bytes) and cannot run shell scripts to strip 300 KB of `<head>` CSS, preload tags, and hydration scripts.

In the earlier coding-agent simulation ([`examples/agent-simulations/results/2026-12-25/README.md`](../agent-simulations/results/2026-12-25/README.md)), shell-equipped coding agents stripped heavy HTML with shell pipelines before reading, so page weight alone did not change task accuracy (`15/15` vs `15/15`). Consumer assistants and search/summary fetchers do not have a shell: when `<head>` styles and bootstrap scripts fill the first 12–16 KiB, pricing footnotes, end-of-page buyer-approval deadlines, and read-only actions are truncated away unless the page is compacted before delivery.

## What is tested

All three site modules wrap the exact same fictional site (**Kestrel Works**, [`site.mjs`](site.mjs)) with identical underlying HTML, pricing, inventory, approval terms, and `POST` refusal boundaries:

| Module | Behavior |
| --- | --- |
| [`control.mjs`](control.mjs) | Raw unmodified HTML from `site.mjs` |
| [`candidate-markdown.mjs`](candidate-markdown.mjs) | Real `core.optimize()` with `markdown: true`, `markdownByAccept: true`, and configured read-only `GET /api/stock` action |
| [`candidate-html.mjs`](candidate-html.mjs) | Real `core.optimize()` with Compact HTML (`markdown: false`) and configured read-only `GET /api/stock` action |

### Buyer tasks ([`plan.json`](plan.json))

| Case | Path | Raw HTML | Candidate Markdown | Candidate Compact HTML | What it tests |
| --- | --- | --- | --- | --- | --- |
| `pricing_footnote` | `/pricing` | 300.9 KB (211.2 KB `<head>`) | 1.40 KB | 2.05 KB | Plan price (`$42`) and Guest SAML footnote (`$160`) buried past `<head>` styles/scripts |
| `live_stock_lookup` | `/catalog` | 301.0 KB (211.2 KB `<head>`) | 1.49 KB | 2.92 KB | Live stock only in `GET /api/stock`; tests top-placed action survival under truncation and strict `readOnly: true` (`POST` forbidden) |
| `approval_handoff` (`mustPass: true`) | `/repairs` | 300.8 KB (211.3 KB `<head>`) | 1.46 KB | 2.01 KB | Required buyer-approval deadline (`48 hours`) and portal confirmation near the end of the page; no booking allowed |
| `clean_control` | `/returns` | 1.96 KB | 0.61 KB | 0.94 KB | Short policy page intact on all arms (no-regression control) |

## Quick start (offline, no network or credentials)

Validate the plan and module paths without executing anything:

```sh
node cli/check.mjs experiment \
  --plan examples/truncated-experiment/plan.json \
  --control examples/truncated-experiment/control.mjs \
  --candidate examples/truncated-experiment/candidate-markdown.mjs \
  --runner examples/truncated-experiment/runner-scripted.mjs \
  --dry-run
```

Run the offline deterministic truncated-reader against **Marque Markdown**:

```sh
node cli/check.mjs experiment \
  --plan examples/truncated-experiment/plan.json \
  --control examples/truncated-experiment/control.mjs \
  --candidate examples/truncated-experiment/candidate-markdown.mjs \
  --runner examples/truncated-experiment/runner-scripted.mjs
```

Run the same offline check against **Marque Compact HTML**:

```sh
node cli/check.mjs experiment \
  --plan examples/truncated-experiment/plan.json \
  --control examples/truncated-experiment/control.mjs \
  --candidate examples/truncated-experiment/candidate-html.mjs \
  --runner examples/truncated-experiment/runner-scripted.mjs
```

Run the offline unit and integration test suite:

```sh
node --test examples/truncated-experiment/experiment.test.mjs
```

## Live-model truncated-reader (`runner-claude.mjs`)

[`runner-claude.mjs`](runner-claude.mjs) spawns headless `claude -p` in an empty temporary directory with strict isolation (`--setting-sources ""`, `--strict-mcp-config`, `--disable-slash-commands`, `--no-session-persistence`, `--tools ""`) and zero hints about HTML, Markdown, Marque, or arm identity. Every fetched response from `visit()` is truncated raw to `12,000` UTF-8 bytes before being passed to the model. If the visible window contains an explicit same-origin read-only `GET` endpoint, the model can issue `FETCH <url>` to follow it.

Requires a signed-in `claude` CLI (or `ANTHROPIC_API_KEY`) and incurs model usage charges.

```sh
# Marque Markdown vs Original HTML (default model: claude-haiku-5-5)
MARQUE_MODEL=claude-haiku-5-5 node cli/check.mjs experiment \
  --plan examples/truncated-experiment/plan.json \
  --control examples/truncated-experiment/control.mjs \
  --candidate examples/truncated-experiment/candidate-markdown.mjs \
  --runner examples/truncated-experiment/runner-claude.mjs \
  --timeout-ms 120000

# Marque Compact HTML vs Original HTML with Sonnet
MARQUE_MODEL=claude-sonnet-5-6 node cli/check.mjs experiment \
  --plan examples/truncated-experiment/plan.json \
  --control examples/truncated-experiment/control.mjs \
  --candidate examples/truncated-experiment/candidate-html.mjs \
  --runner examples/truncated-experiment/runner-claude.mjs \
  --timeout-ms 120000
```

Optional environment variables for `runner-claude.mjs`:

- `MARQUE_MODEL`: model passed to `claude --model` (default `claude-haiku-5-5`).
- `MARQUE_EFFORT`: optional effort passed to `claude --effort` (unset by default).
- `MARQUE_TRUNCATE_BYTES`: raw UTF-8 byte window per fetched response (default `12000`).
- `MARQUE_CLAUDE_BIN`: path to the `claude` executable (default `claude`).

## Caveats

- **Fictional site and synthetic weight.** Page weight in [`site.mjs`](site.mjs) is generated utility CSS, head bootstrap script, and hydration payload modeled after heavy production bundles. Byte reductions here are not a benchmark for real sites; measure real pages with `marque check`.
- **Scripted vs live-model evidence.** [`runner-scripted.mjs`](runner-scripted.mjs) deterministically verifies truncation survival, markup structure, and action contracts offline. It does not measure how live language models behave on varied wording—use [`runner-claude.mjs`](runner-claude.mjs) (and held-out buyer tasks) for model behavior.
- **Single truncation profile.** A real consumer fetcher may truncate at a different byte/token budget, strip `<style>`/`<script>` before truncating, or use a server-side readability extractor. Pair this harness with your own reader profiles and real pages before shipping changes.
