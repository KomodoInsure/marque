# /// script
# requires-python = ">=3.11"
# dependencies = ["jsonschema==4.26.0"]
# ///
"""Small, offline, single-workspace reference reader for Marque history v1."""

import argparse
import hashlib
import json
import re
import sqlite3
from datetime import datetime
from pathlib import Path

from jsonschema import Draft202012Validator

DEMO = Path(__file__).resolve().parent / "demo"
SCHEMA = (DEMO / "event.schema.json").read_bytes()
VALIDATOR = Draft202012Validator(json.loads(SCHEMA))
TIMESTAMP = "%Y-%m-%dT%H:%M:%SZ"


def check(condition, reason):
    if not condition:
        raise ValueError(reason)


def unique_fields(items):
    result = dict(items)
    check(len(result) == len(items), "duplicate JSON object key")
    return result


def parse(raw):
    return json.loads(raw.decode("utf-8"), object_pairs_hook=unique_fields)


def canonical(obj):
    return json.dumps(
        obj, ensure_ascii=False, separators=(",", ":"), sort_keys=True, allow_nan=False
    )


def resource(name, path, digest, size):
    return {"name": name, "path": path, "hash": "sha256:" + digest, "bytes": size}


def descriptor(workspace, digest, size, count):
    return {
        "name": "marque-history",
        "marque": {"version": 1, "workspace": workspace, "records": count},
        "resources": [
            resource("events", "events.jsonl", digest, size),
            resource(
                "event-schema",
                "event.schema.json",
                hashlib.sha256(SCHEMA).hexdigest(),
                len(SCHEMA),
            ),
        ],
    }


def validate(event, workspace):
    error = next(VALIDATOR.iter_errors(event), None)
    # Do not include a customer record or its values in validation errors.
    check(error is None, f"invalid event field: {error.json_path if error else ''}")
    check(event["source"].split(":")[2] == workspace, "foreign workspace")
    kind = event["subject"].split("/")[0]
    check(event["type"] == f"org.marque.{kind}.v1", "type/subject mismatch")
    check(type(event["revision"]) is int, "revision must be an integer")
    for key in ("time", "recordedat"):
        datetime.strptime(event[key], TIMESTAMP)
    check(event["time"] <= event["recordedat"], "source time after recordedat")


def setup(db, workspace):
    check(re.fullmatch(r"[a-z0-9-]+", workspace), "bad workspace name")
    db.execute(
        "CREATE TABLE IF NOT EXISTS owner (singleton INTEGER PRIMARY KEY CHECK(singleton=1), name TEXT NOT NULL)"
    )
    db.execute("INSERT OR IGNORE INTO owner VALUES(1, ?)", (workspace,))
    check(
        db.execute("SELECT name FROM owner").fetchone() == (workspace,),
        "database belongs to another workspace",
    )
    db.execute("""CREATE TABLE IF NOT EXISTS events (
        source TEXT NOT NULL, id TEXT NOT NULL, subject TEXT NOT NULL,
        revision INTEGER NOT NULL, recorded_at TEXT NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY (source, id), UNIQUE (subject, revision))""")


def insert(db, event):
    source, eid, subject = event["source"], event["id"], event["subject"]
    body = canonical(event)
    duplicate = db.execute(
        "SELECT body FROM events WHERE source=? AND id=?", (source, eid)
    ).fetchone()
    if duplicate:
        check(duplicate[0] == body, "event ID reused with a different payload")
        return 0
    owner = db.execute(
        "SELECT source FROM events WHERE subject=? LIMIT 1", (subject,)
    ).fetchone()
    check(not owner or owner[0] == source, "subject has another source of record")
    db.execute(
        "INSERT INTO events VALUES (?,?,?,?,?,?)",
        (source, eid, subject, event["revision"], event["recordedat"], body),
    )
    return 1


def current(db, as_of=None):
    """Return operator state at receipt time. Never pick an older put over a retraction."""
    if as_of is not None:
        check(
            datetime.strptime(as_of, TIMESTAMP).strftime(TIMESTAMP) == as_of,
            "expected UTC seconds",
        )
    rows = db.execute(
        """
        SELECT body FROM (
            SELECT body, ROW_NUMBER() OVER (PARTITION BY subject ORDER BY revision DESC) AS n
            FROM events WHERE recorded_at <= ?
        ) WHERE n=1""",
        (as_of or "9999-12-31T23:59:59Z",),
    )
    latest = (json.loads(row[0]) for row in rows)
    return {e["subject"]: e for e in latest if e["op"] == "put"}


def check_graph(records):
    """Check the complete current graph after all files or rows have been staged."""
    members = set()
    external = set()
    for subject, event in records.items():
        data = event["data"]
        if "external_id" in data:
            key = (event["source"], subject.split("/")[0], data["external_id"])
            check(key not in external, "ambiguous external ID")
            external.add(key)
        if subject.startswith("membership/"):
            members.add((data["person"], data["account"]))
    for event in records.values():
        data = event["data"]
        for ref in ("account", "person", "deal", "exposure"):
            if ref in data:
                check(data[ref] in records, f"unresolved {ref} reference")
        if "person" in data:
            check(
                (data["person"], data["account"]) in members,
                "no matching account membership",
            )
        if "deal" in data:
            check(
                records[data["deal"]]["data"]["account"] == data["account"],
                "deal/account mismatch",
            )
        if "exposure" in data:
            shown = records[data["exposure"]]
            check(shown["time"] <= event["time"], "outcome precedes exposure")
            for key in ("session", "account", "deal"):
                check(
                    data.get(key) == shown["data"].get(key), f"exposure/{key} mismatch"
                )


def restore(db, folder, workspace):
    """All-or-nothing restore. Resource paths and trusted schema come from this reader."""
    for name in ("datapackage.json", "events.jsonl", "event.schema.json"):
        check(not (folder / name).is_symlink(), "expected regular bundle files")
    manifest = parse((folder / "datapackage.json").read_bytes())
    check((folder / "event.schema.json").read_bytes() == SCHEMA, "unrecognized schema")
    digest = hashlib.sha256()
    size = count = added = 0
    with db:
        setup(db, workspace)
        with (folder / "events.jsonl").open("rb") as stream:
            for count, raw in enumerate(stream, 1):
                digest.update(raw)
                size += len(raw)
                try:
                    event = parse(raw)
                    validate(event, workspace)
                    added += insert(db, event)
                except (ValueError, sqlite3.IntegrityError) as error:
                    raise ValueError(f"events.jsonl:{count}: {error}") from error
        expected = descriptor(workspace, digest.hexdigest(), size, count)
        check(
            canonical(manifest) == canonical(expected),
            "manifest, count or checksum mismatch",
        )
        check_graph(current(db))
    return added


def export(db, folder):
    workspace = db.execute("SELECT name FROM owner").fetchone()[0]
    folder.mkdir(mode=0o700)
    (folder / "event.schema.json").write_bytes(SCHEMA)
    digest = hashlib.sha256()
    size = count = 0
    with (folder / "events.jsonl").open("xb") as stream:
        for (body,) in db.execute(
            "SELECT body FROM events ORDER BY recorded_at, source, id"
        ):
            raw = (body + "\n").encode("utf-8")
            digest.update(raw)
            size += stream.write(raw)
            count += 1
    manifest = descriptor(workspace, digest.hexdigest(), size, count)
    (folder / "datapackage.json").write_text(
        json.dumps(manifest, indent=2) + "\n", encoding="utf-8"
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path)
    parser.add_argument("--workspace", required=True)
    parser.add_argument("--db", default=":memory:")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--export", type=Path, help="Write full history to a new directory"
    )
    mode.add_argument(
        "--as-of", help="UTC cutoff for operator view, e.g. 2026-12-02T10:00:00Z"
    )
    parser.add_argument(
        "--subject", help="Inspect one internal record, e.g. signal/priority"
    )
    args = parser.parse_args()
    db = sqlite3.connect(args.db)
    try:
        added = restore(db, args.bundle, args.workspace)
        records = current(db, args.as_of)
        print(
            f"Imported {added} new revisions. {len(records)} active subjects at cutoff."
        )
        if args.subject:
            print(json.dumps(records.get(args.subject), indent=2))
        if args.export:
            export(db, args.export)
    except (OSError, ValueError, sqlite3.Error) as error:
        parser.error(str(error))
    finally:
        db.close()


if __name__ == "__main__":
    main()
