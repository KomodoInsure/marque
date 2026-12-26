# Compare answers and actions across page formats

Does an assistant get the price and conditions right? Did it check the correct limit?
Did it submit anything? A successful evaluation requires the expected answer, the
site's evidence and delivery of the requested variant.

## Run a control in a checkout

Use Node.js 22 or later. From the project root, these commands run locally
without installing packages, using a model or contacting a site.

```sh
npm run demo:contracts
npm run demo:evaluate -- --runs 2
```

The [fictional coverage example](../integration/fixtures/coverage-demo/) asks for
an annual estimate at a specific liability limit. It also asks whether the
estimate is binding and whether flood damage is included. The test site records
the matching lookup. It flags any submission. The scripted reader follows a link
and extracts the estimate and both conditions. All five versions should pass,
each with two requests and no submissions.

To save reports, use `--silent` so npm keeps its own messages off stdout.

```sh
npm run --silent demo:contracts -- --json > fidelity.json
npm run --silent demo:evaluate -- --runs 2 --json > evaluation.json
```

The first command audits the local HTML using the [content contract](README.md#content-contracts).
For individual rule results across HTML and Markdown, run

```sh
f=integration/fixtures/coverage-demo
node cli/check.mjs check --file "$f/coverage.html" --public \
  --url https://rehearse.example/coverage --contracts "$f/contracts.json" --markdown
```

The second command is equivalent to

```sh
node cli/check.mjs evaluate --task "$f/task.json" --site "$f/origin.mjs" \
  --runner "$f/reader.mjs" --actions "$f/actions.json" --runs 2 --json
```

Use `marque` in place of `node cli/check.mjs` after installation. Examples and
test fixtures live in the repository. The npm package includes the CLI and guides.

## Set up another task

Use the [rehearsal task, site and runner interfaces](REHEARSE.md) with three changes.

1. Include an `answer` in the task JSON. A flat object of expected values is the
   answer key. Tell the reader the field names and types in the prompt. Keep
   expected values out of it. Use integer cents for money whenever fractions matter.
2. Supply the original site, **without a Marque wrapper**. Return public HTML
   from the start page. Record downstream events only after verifying the inputs
   and actual result. Use isolated test state and fictional data. Never connect
   the fixture to a production ordering, quoting or payment system.
3. Have the runner return its answer object. The runner receives only `task`,
   `start`, `visit`, an abort `signal` and a callback `reportUsage({ inputTokens, outputTokens })`.
   Call it once per model call if the provider supplies both counts. Use
   nonnegative safe integers. When omitted, usage is unknown. Listen to the
   signal to cancel provider calls at the deadline. The evaluator allows 200 ms
   for cleanup before terminating the worker. External services may still charge
   for work already started.

As with `rehearse`, the modules are trusted Node code running with your
permissions. The worker separates attempts, but it cannot prevent a module
from reading the answer file or making outside requests. Only give an assistant
the buyer's question, pages it actually visited and access to the local visit tool.

## Compare the variants

Each round starts three fresh attempts, or five with `--actions`. The CLI rotates
which variant goes first in each successive round.

| Variant | Starting page |
| --- | --- |
| original | The response from your site |
| html | Compact HTML |
| markdown | Markdown |
| html+actions | Compact HTML with every configured action |
| markdown+actions | Markdown with every configured action |

The site sees the runner's request. On exact GETs of the start URL, the evaluator
passes the site's response to the real optimizer for the selected representation.
It simulates a named reader and the corresponding Accept preference at that
boundary. Other requests go directly to the local site. Supply actions only for
the starting path. The CLI records which format and how many configured actions
actually reached the first visit. A fallback or missing action fails that variant,
even if the assistant got the answer right. A delivered action does not establish
that the reader used it.

`--runs` is 1–20 rounds. `--timeout-ms` is 100–300000 milliseconds per attempt.
The defaults are 1 and 30000. A setup error or timeout stops the comparison early.
The defaults run a single smoke test. For a performance study, fix the model and
client versions, question, tools, output limits and site data. Vary the scenarios,
including cases where no result qualifies. Repeat each scenario and report every
failed or interrupted trial. Compare an action-enabled variant with the same
format without actions to separate action discovery from formatting.

## Run a model from a cloud shell

The repository includes an optional command reader in `examples/evaluation/`.
It sends synthetic content to the configured command, which may incur charges.
Use a working CLI login and check the provider's terms and budget first.
The example below requires a signed-in Codex CLI with `exec --json` support.
Set `MARQUE_MODEL` to pin a model if desired.

```sh
codex login status
f=integration/fixtures/coverage-demo
MARQUE_READER="$PWD/examples/evaluation/codex-reader.mjs" \
  node cli/check.mjs evaluate --task "$f/task.json" --site "$f/origin.mjs" \
  --runner examples/evaluation/command-reader.mjs --actions "$f/actions.json" \
  --runs 1 --timeout-ms 150000 --json > model-evaluation.json
```

The example starts a new command for each decision and resends the task and pages
seen so far. For five variants and this fixture's three-request maximum, budget
for up to 15 command calls per round. Codex runs in a fresh directory, in read-only
mode, and the adapter rejects turns that report tool calls. That does not isolate
the process from all local resources. Use only trusted synthetic pages.

For a different CLI, set `MARQUE_READER` to the absolute path of a trusted executable.
It receives one JSON object on stdin with `task` and `pages`. Each page has
`url`, `status`, `type` and `body` (first 16,000 UTF-16 code units). Reply on stdout
with one JSON object containing either `get` (a URL) or `answer` (the final object).
An optional `usage` object can supply the two token counts for this call. The reader
permits local GETs only. It caps input at 128 KiB, output at 64 KiB and command
time at 45 seconds. A nonzero command exit is a runner error.

## Read the report

- `requestedPerVariant` is the planned number of attempts for each variant.
  Check `runs` before comparing. A zero count may mean the test stopped early.
- `served` counts attempts that received the requested page. `correctAnswers`
  counts exact structured answers independently of delivery and site evidence.
  `completed` counts attempts that passed all three checks. `forbidden` counts
  attempts with a forbidden site event. `requests` is the sum of local visits.
- Each attempt has a verdict, answer grade, event counts, failures and any
  delivery record. `elapsedMs` includes worker startup, reading and model time.
  `usage` sums runner-reported counts, or is null if none were supplied. Neither
  represents an independently verified provider bill.
- Reports omit answers, prompt, response bodies and raw request URLs. Keep
  publisher-defined event labels and miss patterns free of personal information.

Exit **0** means all variants passed every attempt. **1** means at least one
check failed, **4** a test error and **5** invalid inputs. The command tests
the supplied scenario. It cannot grade free-form prose or prove a population-wide
change in completion rates.
