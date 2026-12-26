# Agent simulations

A benchmark of how AI agents do when the same page is served in different formats. Each session gets one question, one local site and one format, and is told nothing else. It measures whether the answer is right, whether the agent used the site's read-only endpoint, and how much it downloaded and read.

The findings are in [`results/2026-12-25`](results/2026-12-25/README.md). They describe Marque as of commit `93e348b`, before it moved actions to the start of the page. This folder is not part of a source release, and `npm test` does not run it.

| Variant | What the agent gets |
| --- | --- |
| `original_html` | The publisher's page, 301 to 493 KB, with scripts, styles and a hydration payload |
| `compact_html` | Marque's compact HTML |
| `marque_markdown` | Marque's Markdown |
| `marque_actions_html` | Compact HTML with a [configured action](../../README.md#optional-configured-actions) as a form |
| `marque_actions_markdown` | Markdown with the same action under `## Actions` |

All Marque output comes from this repository's `core/`. The four sites are in [`sites/`](sites/).

## Look at a site

It needs Node.js 22+, with nothing to install, and listens on `127.0.0.1` only.

```sh
node examples/agent-simulations/server.mjs --site hidden --variant marque_markdown --port 8790 --log /tmp/hidden.ndjson
curl http://127.0.0.1:8790/pricing
```

- `--site` is `pricing`, `inventory`, `compliance` or `hidden`.
- `--clean` removes the retired prices from `hidden`.
- `--wording` is `plain`, `described`, `top` or `example`. The last two move the action to the top of the Markdown. Marque now does that itself, so `top` serves the same page as `described`, and `example` only adds a filled-in URL.

The log has one line per request, with known paths, sizes, statuses and checked parameters. Headers, addresses, raw queries and unknown paths are never written.

To see the pages of the published run, serve them with the core of that time from a separate checkout:

```sh
git worktree add --detach /tmp/marque-measured 93e348b
cp -R examples/agent-simulations /tmp/marque-measured/examples/
node /tmp/marque-measured/examples/agent-simulations/server.mjs --site inventory --variant marque_actions_html --port 8790
```

## Run sessions

**This uses your Claude account.** The 145 sessions of the published run came to $7.25 at list price. You need the `claude` command, signed in. The sandbox settings were tried on macOS only.

```sh
node examples/agent-simulations/run.mjs --seed my-seed --out /tmp/my-run --only t001,t002   # a few
node examples/agent-simulations/run.mjs --seed my-seed --out /tmp/my-run                    # all, resumes if stopped
```

The seed fixes the run order and stock numbers. Models and repetitions are in [`protocol.mjs`](protocol.mjs). Raw streams in `--out/raw` contain local paths, so do not publish them.

To summarize a run, put its records in one folder with a protocol that names the seed. The tables cover whole runs, so a partial one is reported as incomplete.

```sh
mkdir -p /tmp/my-results
echo '{"seed":"my-seed"}' > /tmp/my-results/protocol.json
node -e 'const fs=require("fs"),d="/tmp/my-run/";for(const f of fs.readdirSync(d).filter(f=>/^t\d+\.json$/.test(f)).sort())console.log(JSON.stringify(JSON.parse(fs.readFileSync(d+f))))' > /tmp/my-results/trials.ndjson
node examples/agent-simulations/summarize.mjs /tmp/my-results
```

## Keep it blind

- Start sessions with `run.mjs`, not as subagents of a session in this repository. Those can see the branch name and folder.
- Keep hints about formats, forms, endpoints and testing out of the prompts. A test checks this.
- Change grading rules or comparisons before a run, and commit them first. Report anything you add later as added later.

## Files

| File | What it does |
| --- | --- |
| [`protocol.mjs`](protocol.mjs) | Cells, prompts, models and run order |
| [`server.mjs`](server.mjs) | Serves one site in one variant and logs requests |
| [`run.mjs`](run.mjs) | Runs sessions in isolated folders |
| [`session.mjs`](session.mjs) | Turns a session into a record without local details, and flags protocol breaks |
| [`grade.mjs`](grade.mjs) | Grades answers, sources and endpoint calls by rule |
| [`summarize.mjs`](summarize.mjs) | Checks the records against the plan and prints the tables |

```sh
node --test examples/agent-simulations/simulations.test.mjs
```
