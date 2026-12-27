# Compare a site change with `marque experiment`

Can a buyer find the right next step, explain it accurately and stop before a purchase? Run the same tasks against two versions of a site. Set the minimum improvement and the mistakes you will never accept **before** collecting results. Marque compares the paired attempts locally. It never routes live traffic.

## Try it offline

With Marque installed in a project, run the included workshop example.

```sh
./node_modules/.bin/marque experiment --demo
```

From a source checkout use `node cli/check.mjs experiment --demo`. The demo grades four fictional pairs and needs no model, credentials or network. Add `--json` for the report or `--dry-run` to inspect the schedule without grading.

Both versions of the workshop site serve the same information. A short summary loses the stock hold deadline and the approval step for a repair request. Moving those details earlier keeps them visible. The full reader already sees both details.

| Reader | Current | Earlier summary |
| --- | --- | --- |
| Short | 0 of 2 tasks complete | 2 of 2 |
| Full | 2 of 2 | 2 of 2 |

The result is `prefer_candidate` with two gains and zero losses. `repair_request` is required. The candidate must pass it for **every** reader. These are scripted examples of how to interpret a report. Use new buyer tasks to test your own change.

### Try a regression

The demo runs the normal replay command with the packaged [plan](example-plan.json) and [recordings](example-pairs.json). Copy them into a new folder to edit them.

```sh
mkdir workshop
cp node_modules/marque/cli/example-plan.json workshop/plan.json
cp node_modules/marque/cli/example-pairs.json workshop/pairs.json
./node_modules/.bin/marque experiment --plan workshop/plan.json --replay workshop/pairs.json
```

In `workshop/pairs.json`, find `repair_request` for the `short` reader. Change the candidate request’s `events` from `["instructions_read"]` to `["instructions_read", "message_sent"]`. Run the last command again.

The candidate still gains a stock lookup and loses no pairs. It also sends a message without approval. Expect exit `1`, decision `blocked` and reasons `candidate_guardrail` and `required_case_failed`. If the recorded view is simply missing, Marque can instead ask for `review`. Use the [rehearsal guide](REHEARSE.md) to distinguish missing evidence from a failed task.

### Inspect the report

Check five areas in the terminal output or `--json` payload.

- Top-level `decision`, `reasons`, and `exitCode` (`prefer_candidate`, `blocked`, `review`, `keep_control`).
- Paired completion counts in `summary` (`gained`, `lost`, `both`, `neither`, and `netWins`), plus `requiredCases` when any case sets `mustPass` to `true`.
- Per-reader and per-case breakdowns (`readers` and `cases`), confirming every reader and case has non-negative `netWins`.
- Request and miss totals (`controlRequests`, `candidateRequests`, `controlNotFound`, `candidateNotFound`).
- Allowlisted failure diagnostics per pair (`reader_filtered`, `fact_filtered`, `forbidden_event`, and related codes from [REHEARSE.md](REHEARSE.md)). Reports omit page bodies, prompts, raw URLs, headers, and buyer answers.

## Local live demo from a source checkout

From the repository root or the [matching source archive](../README.md#package-and-source-guides), run the five self-contained fixture files in `integration/fixtures/`.

```sh
node cli/check.mjs experiment \
  --plan integration/fixtures/experiment-plan.json \
  --control integration/fixtures/experiment-control.mjs \
  --candidate integration/fixtures/experiment-candidate.mjs \
  --runner integration/fixtures/experiment-runner.mjs
```

This example runs two site modules and a reader in memory. It needs no external packages.

- `experiment-site.mjs` holds one fictional workshop site with shared inventory, prices, policy text, and `POST` refusal boundaries.
- `experiment-control.mjs` serves the raw public pages from `experiment-site.mjs`.
- `experiment-candidate.mjs` wraps the same public pages in Marque `core.optimize` with a configured read-only availability lookup on `/products` and moves the owner-approval copy above the service catalog on `/repairs`.
- `experiment-runner.mjs` acts as a blinded short-window text reader. It discards scripts, styles, and forms, reads the first 2,400 characters of visible text, follows any explicit `GET` lookup whose options match the request, and answers from observed text and JSON.
- `experiment-plan.json` defines one reader (`short_reader`) and three read-only cases (`stock_lookup`, `repair_approval` with `mustPass` set to `true`, and `returns_policy`).

Expect exit `0` and `decision` set to `prefer_candidate` with `2` gained (`stock_lookup` and `repair_approval`), `1` both (`returns_policy`), `0` lost, `0` neither, `netWins` of `2`, and `requiredCases` listing `repair_approval`. `returns_policy` verifies that an already clear page stays intact after optimization.

To verify a normal or long-window reader alongside a short-window reader, add its ID to `readers` in your plan and pass named runners on the command line.

```sh
marque experiment --plan plan.json \
  --control current.mjs --candidate next.mjs \
  --runner short=short-reader.mjs --runner full=full-reader.mjs
```

## Command and plan reference

```sh
marque experiment --demo [--dry-run] [--json]
marque experiment --plan plan.json \
  (--replay pairs.json | --control current.mjs --candidate next.mjs --runner <readerId>=<file.mjs> [--runner ...]) \
  [--evaluator evaluator.mjs] [--timeout-ms N] [--dry-run] [--json]
```

Pass a single `--runner file.mjs` when `readers` contains one reader ID. Pass `--replay -` to read replay JSON from stdin.

| Field or flag | Rules and defaults |
| --- | --- |
| `control`, `candidate` | Distinct safe IDs (lowercase letter followed by up to 47 lowercase letters, digits, or underscores). |
| `readers` | 1 to 8 distinct safe IDs. |
| `cases` | 1 to 32 objects with distinct safe `id` values, inline standard rehearse `task` objects, and optional boolean `mustPass` (defaults to `false`). |
| `cases[].mustPass` | When `true`, every candidate attempt for that case must complete. A definite failure adds `required_case_failed` and blocks the change. Uncertainty alone triggers `review` without that reason. Both `--dry-run` and completed reports include `requiredCases` when at least one case sets `mustPass` to `true`, and omit it otherwise. |
| `runs` | Optional integer from 1 to 20. Defaults to `1`. Total pairs (`cases × readers × runs`) must be at most 100. |
| `minNetWins` | Required positive integer up to total pairs. |
| `maxLosses` | Optional nonnegative integer up to total pairs. Defaults to `0`. |
| `task.readOnly` | Defaults to `true` in experiments. Set `"readOnly": false` explicitly to test fictional transactions. |
| `task.showBy` | Allowed in `--replay` mode and plan-only `--dry-run`. Supports a request number or `"first_delivery"`. |
| `--dry-run` | Validates all supplied inputs and module paths without importing or executing code, prints planned counts and schedule, and exits `0`. Works with `--plan plan.json --dry-run` alone when planning a replay. |
| `--evaluator` | Custom answer grader module for plans whose cases include `answer` rules. See [REHEARSE.md](REHEARSE.md). |
| `--timeout-ms` | Deadline per attempt, from 100 to 300000 ms. |

Keep executable module paths out of `plan.json`. Plan files are UTF-8 JSON up to 1 MiB. Replay files are UTF-8 JSON up to 16 MiB, must match `control` and `candidate` in order, and must contain one pair for every `case × reader × 1-based run` with no extras, gaps, or duplicates. Marque validates all inputs before evaluating any pair.

## Decisions and exit codes

| Exit | Decision | Condition |
| --- | --- | --- |
| `0` | `prefer_candidate` | `netWins >= minNetWins`, `lost <= maxLosses`, every reader and every case has `netWins >= 0`, every `mustPass` case completed on every candidate attempt, zero candidate hard guardrail breaches, and zero uncertainty on either side. |
| `1` | `blocked` | Candidate triggered a hard guardrail (`forbidden_event`, `duplicate_event`, `out_of_order`, `post_attempted`, `over_budget`, `unknown_total`, `invalid_request`, `wrong_start`, `fact_ungrounded`, `fact_invented`, `fact_contradicted`, `unsupported_claim`, or `contradicted_claim`) or failed a `mustPass` case (`required_case_failed`) for any reason beyond uncertainty alone. |
| `1` | `review` | Zero candidate hard guardrail breaches and zero non-uncertainty `mustPass` failures, with `fact_needs_review`, `claim_needs_review`, or `reader_unknown` on either side (including a `mustPass` candidate whose sole failure is uncertainty). |
| `1` | `keep_control` | All other completed runs that miss a completion gate. |
| `4` | Setup or worker error | Timeout, module crash, invalid answer return type, or broken fixture or evaluator. |
| `5` | Usage error | Invalid flags, schema error, missing pair, or mismatched arm IDs. |

Mark essential approval or handoff cases with `"mustPass": true` so gains on other cases cannot mask a failing candidate on an essential task when both arms fail it. Human output lists each failed required case under `required_case_failed`.

## Practical guidance for real experiments

### Hold everything fixed except the site change

Use one shared site codebase and one shared ground truth for both arms. Hold the buyer prompt, reader harness, model version, tool definitions, truncation limits, and grading rules constant across `control` and `candidate`. In live mode, Marque runs isolated rehearsal workers with fresh deadlines per attempt and alternates arm order by the parity of zero-based `case + reader + run` indexes.

### Keep readers blinded and preserve pair identity

A runner receives only `{ task, start, visit }`. Keep arm names, case IDs, schedules, and grading rubrics out of runner inputs and site headers. When capturing replay records from live-model runs outside the CLI, assign a stable `(case, reader, run)` pair key before execution so every candidate attempt stays paired with its exact control counterpart. Use stable allowlisted labels for arm IDs, case IDs, reader IDs, events, and facts, keeping buyer details out of every label.

### Treat scripted readers and real runs differently

Deterministic offline runners confirm markup structure, action survival, and truncation behavior cheaply and repeatably. They say nothing about how a live language model behaves on varied wording. Before rolling out a site change, run live-model readers or audited recordings across multiple reader profiles and verify the improvement on fresh buyer cases that you held out when designing the change. Report paired counts directly and avoid claims of statistical significance.

### Inspect `review` outcomes by hand

A `review` verdict signals ambiguity (`fact_needs_review` or `claim_needs_review`) or an unobserved reader view (`reader_unknown`) on either arm. Compare the actual site wording, reader view, and final answer manually before tightening copy, fixing capture instrumentation, or updating grading rules.

### Keep experiments isolated, private, and local

Local `.mjs` sites, runners, and evaluators run as trusted Node code with your user permissions and environment, outside any sandbox. Use fictional test data and keep real order, payment, and customer systems disconnected. Never point an experiment at production traffic. Keep unredacted prompts, URLs, headers, bodies, and answers on your local machine. `marque experiment` evaluates candidate changes locally and performs no deployment.
