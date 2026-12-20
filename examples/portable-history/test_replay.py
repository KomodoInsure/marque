# /// script
# requires-python = ">=3.11"
# dependencies = ["jsonschema==4.26.0"]
# ///
"""Replay the fictional workspace and try malformed or contradictory histories."""

import hashlib
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

import replay


class HistoryTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        self.rows = [
            json.loads(line)
            for line in (replay.DEMO / "events.jsonl").read_bytes().splitlines()
        ]

    def make_bundle(self, rows):
        path = self.root / "input"
        path.mkdir(exist_ok=True)
        raw = "".join(replay.canonical(row) + "\n" for row in rows).encode()
        manifest = replay.descriptor(
            "demo", hashlib.sha256(raw).hexdigest(), len(raw), len(rows)
        )
        (path / "datapackage.json").write_text(json.dumps(manifest))
        (path / "events.jsonl").write_bytes(raw)
        (path / "event.schema.json").write_bytes(replay.SCHEMA)
        return path

    def latest(self, subject):
        return max(
            (e for e in self.rows if e["subject"] == subject),
            key=lambda e: e["revision"],
        )

    def test_retry_and_deterministic_fresh_restore(self):
        self.assertEqual(replay.restore(self.db, replay.DEMO, "demo"), 26)
        self.assertEqual(replay.restore(self.db, replay.DEMO, "demo"), 0)
        self.assertEqual(len(replay.current(self.db)), 21)
        a, b = self.root / "first", self.root / "second"
        replay.export(self.db, a)
        fresh = sqlite3.connect(":memory:")
        self.addCleanup(fresh.close)
        self.assertEqual(replay.restore(fresh, a, "demo"), 26)
        replay.export(fresh, b)
        for file in a.iterdir():
            self.assertEqual(file.read_bytes(), (b / file.name).read_bytes())

    def test_reordered_and_late_information(self):
        replay.restore(self.db, self.make_bundle(self.rows[::-1]), "demo")
        early = replay.current(self.db, "2026-12-02T10:00:00Z")
        self.assertEqual(early["signal/priority"]["data"]["value"], "timeline")
        late = replay.current(self.db, "2026-12-02T11:30:00Z")
        self.assertEqual(
            late["signal/priority"]["data"]["value"], "field_compatibility"
        )
        self.assertEqual(late["deal/d32"]["data"]["stage"], "renewal")
        self.assertNotIn("exposure/guide", late)
        self.assertNotIn("outcome/d31-verified", late)

    def test_retraction_wins_over_old_replay(self):
        replay.restore(self.db, replay.DEMO, "demo")
        old = next(
            e
            for e in self.rows
            if e["subject"] == "signal/extra" and e["revision"] == 1
        )
        replay.restore(self.db, self.make_bundle([old]), "demo")
        self.assertNotIn("signal/extra", replay.current(self.db))
        self.assertIn("signal/extra", replay.current(self.db, "2026-12-02T12:02:30Z"))

    def test_conflicting_id_rolls_back_batch(self):
        replay.restore(self.db, replay.DEMO, "demo")
        new = dict(self.rows[0], id="account-alder-2", revision=2)
        conflict = dict(self.rows[1], purpose="none")
        with self.assertRaisesRegex(ValueError, "ID reused"):
            replay.restore(self.db, self.make_bundle([new, conflict]), "demo")
        self.assertEqual(replay.current(self.db)["account/alder"]["revision"], 1)

    def test_same_revision_with_new_id(self):
        self.rows.append(dict(self.rows[0], id="new-id"))
        with self.assertRaisesRegex(ValueError, "UNIQUE"):
            replay.restore(self.db, self.make_bundle(self.rows), "demo")

    def test_reject_workspace_mix(self):
        self.rows[-1]["source"] = "urn:marque:other:crm"
        with self.assertRaisesRegex(ValueError, "foreign workspace"):
            replay.restore(self.db, self.make_bundle(self.rows), "demo")
        self.assertEqual(replay.restore(self.db, replay.DEMO, "demo"), 26)
        with self.assertRaisesRegex(ValueError, "database belongs"):
            replay.restore(self.db, replay.DEMO, "other")

    def test_reject_account_mix(self):
        self.latest("signal/priority")["data"]["deal"] = "deal/d12"
        with self.assertRaisesRegex(ValueError, "deal/account mismatch"):
            replay.restore(self.db, self.make_bundle(self.rows), "demo")

    def test_outcome_points_to_actual_session(self):
        self.latest("outcome/d31-verified")["data"]["session"] = "s3"
        with self.assertRaisesRegex(ValueError, "exposure/session mismatch"):
            replay.restore(self.db, self.make_bundle(self.rows), "demo")

    def test_no_contact_join_by_guessing(self):
        rows = [row for row in self.rows if row["subject"] != "membership/m7"]
        with self.assertRaisesRegex(ValueError, "no matching account membership"):
            replay.restore(self.db, self.make_bundle(rows), "demo")

    def test_external_keys_are_case_sensitive(self):
        self.latest("account/cedar")["data"]["external_id"] = "ORG-100"
        replay.restore(self.db, self.make_bundle(self.rows), "demo")
        accounts = replay.current(self.db)
        self.assertEqual(accounts["account/cedar"]["data"]["external_id"], "ORG-100")
        self.assertEqual(accounts["account/alder"]["data"]["external_id"], "org-100")

    def test_ambiguous_identity(self):
        self.latest("account/cedar")["data"]["external_id"] = "org-100"
        with self.assertRaisesRegex(ValueError, "ambiguous external ID"):
            replay.restore(self.db, self.make_bundle(self.rows), "demo")

    def test_source_cannot_overwrite_another_source(self):
        self.latest("signal/priority")["source"] = "urn:marque:demo:other"
        with self.assertRaisesRegex(ValueError, "another source of record"):
            replay.restore(self.db, self.make_bundle(self.rows), "demo")

    def test_evidence_must_retain_its_reference(self):
        del self.latest("signal/priority")["data"]["evidence"]["ref"]
        with self.assertRaisesRegex(ValueError, "invalid event field"):
            replay.restore(self.db, self.make_bundle(self.rows), "demo")

    def test_invalid_payloads(self):
        for bad in [
            {"type": "org.marque.account.v2"},
            {"subject": "person/not-an-account"},
            {"time": "2026-02-30T00:00:00Z"},
            {"data": {"external_id": "org-100", "accidental_content": "protected"}},
            {"recordedat": "2025-01-01T00:00:00Z"},
        ]:
            with self.subTest(bad=bad), self.assertRaises(ValueError) as err:
                replay.restore(self.db, self.make_bundle([self.rows[0] | bad]), "demo")
            self.assertNotIn("protected", str(err.exception))

    def test_broken_manifest_is_atomic(self):
        folder = self.make_bundle(self.rows)
        with (folder / "events.jsonl").open("ab") as stream:
            stream.write((replay.canonical(self.rows[0]) + "\n").encode())
        with self.assertRaisesRegex(ValueError, "checksum mismatch"):
            replay.restore(self.db, folder, "demo")
        self.assertEqual(replay.restore(self.db, replay.DEMO, "demo"), 26)

    def test_unknown_schema(self):
        folder = self.make_bundle(self.rows)
        (folder / "event.schema.json").write_text("{}")
        with self.assertRaisesRegex(ValueError, "unrecognized schema"):
            replay.restore(self.db, folder, "demo")


if __name__ == "__main__":
    unittest.main()
