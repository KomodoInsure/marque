# Portable customer history

A proposed data contract for Marque. This example restores a fictional B2B history into SQLite, replays it at a chosen moment and exports a portable copy. It uses no customer credentials or hosted services.

## Try it

From this directory, with [uv](https://docs.astral.sh/uv/) and Python 3.11 or newer, run

```sh
uv run replay.py demo --workspace demo --subject signal/priority --as-of 2026-12-02T10:00:00Z
uv run replay.py demo --workspace demo --subject signal/priority
uv run test_replay.py
```

The first run may download Python and the pinned JSON Schema validator. After that, add `--offline` after `uv run` to run from the local cache. You can also use a Python environment with `jsonschema==4.26.0` installed.

At 10:00 UTC the seller's estimate was `timeline`. The buyer had corrected that estimate at 09:15, but the call sync did not arrive until 11:30. A later view shows `field_compatibility` and the supporting excerpt. Both views come from the same file.

For a round trip on macOS or Linux, use a fresh directory for each export.

```sh
work=$(mktemp -d)
uv run replay.py demo --workspace demo --db "$work/a.sqlite" --export "$work/first"
uv run replay.py demo --workspace demo --db "$work/a.sqlite"
uv run replay.py "$work/first" --workspace demo --db "$work/b.sqlite" --export "$work/second"
diff -ru "$work/first" "$work/second"
```

Expect 26 new revisions, then zero, then 26 on the fresh restore. Both current views have 21 active records. The two newly exported folders should be byte-identical. An export normalizes field and row order, so the hand-written input can differ.

## File contract

| File | Purpose |
| --- | --- |
| [datapackage.json](demo/datapackage.json) | One workspace per package. Specifies format version, resource paths, sizes, SHA-256 checksums and the number of event lines. |
| [event.schema.json](demo/event.schema.json) | JSON Schema 2020-12 for each change. The reader accepts its known schema and fixed local files only. |
| [events.jsonl](demo/events.jsonl) | UTF-8, one structured CloudEvent per line. Each put contains the complete selected state of one logical record. A retraction has empty data. |

This is a narrow application of [CloudEvents](https://github.com/cloudevents/spec/blob/v1.0.2/cloudevents/spec.md), [JSON Lines](https://jsonlines.org/) and [Frictionless Data Package](https://datapackage.org/standard/data-package/). The CloudEvents version is independent of the Marque event type version. This reader intentionally implements only the proposed Marque package.

## Map a customer source

1. Bind the connector to a workspace and an opaque source ID. Map the original object type and external key to a stable subject. Preserve case. Require explicit links when resolving IDs from different systems.
2. Convert company and contact rows into `account` and `person` records. Emit `membership` for each known relationship. Map each opportunity to its own `deal`. In the fixture, `account/aster` has two deals. A condition on the pilot does not become a condition on the renewal.
3. Turn an observed action, seller statement or buyer-confirmed requirement into a `signal`. Retain a source reference and optionally a reviewed excerpt. Keep agent predictions separately with their supporting event IDs and model version.
4. Write an `exposure` when content was actually served. Capture route, content and policy versions, session, audience and variant. Write an `outcome` when a result occurs. Only link outcomes to exposures when the relationship is explicit and the session and scope match.
5. For live ingestion, stamp `recordedat` on first acceptance. Persist the source cursor only after the records commit. Overlap pulls and reuse stable event IDs on retries. This reference reader accepts recorded times from a trusted restore package. It has no live connector.

### Update rules

- `source` and `id` identify a change. Exact repeats are harmless. Conflicting repeats and duplicate subject revisions are errors. Each subject has one source of record in this example.
- `subject` and `revision` identify a version of a business record. Use a higher revision for corrections and a new subject for independent occurrences. Arrival order is irrelevant.
- `time` records when the source event occurred. `recordedat` is when Marque could first use that version. Both use UTC with whole seconds in this draft. The operator view filters by receipt time before selecting the highest revision and applying retractions.
- `purpose` records permitted intent for downstream policy checks (`learn`, `select`, `both` or `none`). This is an internal audit reader. It returns private values and does not implement authorization. Never expose the reader directly to a site or a visiting agent.

### Read the same folder independently

With DuckDB the following query reads the earlier value directly from the file.

```sql
WITH known AS (
  SELECT *, row_number() OVER (
    PARTITION BY subject ORDER BY revision DESC
  ) AS position
  FROM read_json('demo/events.jsonl', format = 'newline_delimited')
  WHERE recordedat <= TIMESTAMP '2026-12-02 10:00:00'
)
SELECT subject, data.value AS priority
FROM known
WHERE position = 1 AND op = 'put' AND subject = 'signal/priority';
```

## Boundaries

The importer checks manifest integrity, record shape, identities and the current relationship graph in a single transaction. It holds that graph in memory. This small example assumes a trusted local bundle. Checksums detect changed bytes. They do not authenticate a sender.

A retraction hides a record from the current view. Earlier revisions remain in history. A real erasure workflow must also remove protected content from history, derived outputs and future exports. Reapply current visibility and withdrawal rules before using historical records.

A migration of a complete Marque instance would need a separate export of approved content, policies, identity mappings, source cursors and any selected source artifacts. Reconnect credentials at the destination and rebuild indexes. This prototype only transfers normalized history.
