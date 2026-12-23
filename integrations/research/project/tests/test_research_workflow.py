"""Synthetic checkout only. Never touch a project's experiments, approvals, sessions or ops DB."""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_research_runtime import FIXTURE_EXP_ID, FIXTURE_TOPIC, _fixture_protocol
import research_runtime as rt
import research_signals as signals
import research_validator as rv
import research_workflow as workflow
from research_workflow_facts import framing, snapshot
from research_workflow_observation import legacy

PROTOCOL = "models/" + FIXTURE_EXP_ID.replace("/", "/experiments/") + "/PROTOCOL.md"
APPROVAL = f"research/reports/{FIXTURE_TOPIC}/approval.json"
CHANNEL = "research-room-0123456789abcdef"


def commit(root, *paths):
    subprocess.run(["git", "add", "--", *paths], cwd=root, check=True)
    subprocess.run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                    "commit", "-qm", "synthetic inputs"], cwd=root, check=True)


def fixture(root):
    subprocess.run(["git", "init", "-q"], cwd=root, check=True)
    (root / PROTOCOL).parent.mkdir(parents=True)
    (root / PROTOCOL).write_text(_fixture_protocol())
    (root / APPROVAL).parent.mkdir(parents=True)
    for kind in ("questions", "plans"):
        path = root / f"research/{kind}/2026-12-19-{FIXTURE_TOPIC}.md"
        path.parent.mkdir(parents=True)
        path.write_text("Synthetic research workflow fixture. No empirical data.")
    commit(root, PROTOCOL, "research/questions", "research/plans")


def verdict(root, approved):
    data = {"approved": approved, "approved_by": "test lead", "experiment_id": FIXTURE_EXP_ID,
            "protocol_sha256": hashlib.sha256(rv.immutable_projection((root / PROTOCOL).read_text()).encode()).hexdigest()}
    (root / APPROVAL).write_text(json.dumps(data))
    return data


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "repo"
        self.root.mkdir()
        self.enterContext(patch.dict(os.environ, XDG_STATE_HOME=tmp.name))
        fixture(self.root)

    def test_only_committed_positive_exact_framing_may_resolve(self):
        root = self.root
        exp, binding, _ = framing(root, PROTOCOL, {})
        self.assertTrue(exp["human_decision_pending"])
        case = dict(id="2:0", role="research-lead", inputs=[binding], reason="approval")
        run = dict(id="synthetic", cases=[case])
        verdict(root, True)
        with self.assertRaisesRegex(ValueError, "uncommitted"):
            workflow.resolve(root, run, "sync_approval", PROTOCOL)
        with self.assertRaisesRegex(ValueError, "only a paused"):
            workflow.resolve(root, run, "resume", PROTOCOL)
        commit(root, APPROVAL)
        with patch.object(workflow, "cli") as cli:
            workflow.resolve(root, run, "sync_approval", PROTOCOL)
            answer = json.loads(cli.call_args.args[-1])
            self.assertIs(answer["approved"], True)
        prior = {"valid": True, "approval": answer["approval_sha256"]}
        self.assertFalse(framing(root, PROTOCOL, prior)[0]["human_decision_pending"])
        path = root / PROTOCOL
        path.write_text(path.read_text().replace("Synthetic hypotheses", "Changed hypotheses"))
        self.assertTrue(framing(root, PROTOCOL, prior)[0]["human_decision_pending"])
        with self.assertRaisesRegex(ValueError, "framing changed"):
            workflow.resolve(root, run, "sync_approval", PROTOCOL)

    def test_delegation_and_refusal_on_disk_or_head(self):
        path = f"research/review-policy/{FIXTURE_EXP_ID.partition('/')[0]}.json"
        (self.root / path).parent.mkdir()
        (self.root / path).write_text(json.dumps(dict(human_review="delegated", from_experiment=1,
                                                     require_human=[], authority="Owner delegation for this test")))
        commit(self.root, path)
        self.assertFalse(framing(self.root, PROTOCOL, {})[0]["human_decision_pending"])
        verdict(self.root, False)
        self.assertEqual(framing(self.root, PROTOCOL, {})[0]["approval"], "refused")
        commit(self.root, APPROVAL)
        verdict(self.root, True)
        self.assertEqual(framing(self.root, PROTOCOL, {})[0]["approval"], "refused")

    def test_receipt_pinned_to_channel(self):
        turn = dict(channel=CHANNEL, next_step="Read it", evidence="room")
        first = snapshot(self.root, PROTOCOL, turn, {})
        path = rt.completion_path(signals.signals_dir_for_experiment(self.root, FIXTURE_EXP_ID), CHANNEL)
        self.assertEqual(first["pending"]["path"], str(path))
        path.write_text(json.dumps(dict(completion_channel="another", ok=True)))
        with self.assertRaisesRegex(ValueError, "another channel"):
            snapshot(self.root, PROTOCOL, turn, {})
        path.write_text(json.dumps(dict(completion_channel=CHANNEL, ok=False, mode="room")))
        actual = snapshot(self.root, PROTOCOL, turn, {})["facts"]
        self.assertFalse(actual["receipts_since_wake"][0]["ok"])
        self.assertEqual(actual["handoff"]["next_step"], "Read it")
        with self.assertRaisesRegex(ValueError, "invalid completion"):
            snapshot(self.root, PROTOCOL, {**turn, "channel": "../../elsewhere"}, {})

    def test_cutover_refuses_running_or_retiring_seat_in_checkout(self):
        args = dict(action="start", session="fixture", run_id="trial", execute=True, protocol_path=PROTOCOL)
        prefix = "research-" + rt.state_db_path(self.root).parent.name + "-"
        row = {"id": prefix + "another-run", "status": "running"}
        with patch.object(workflow, "cli", return_value=[row]) as cli:
            with self.assertRaisesRegex(ValueError, "already running"):
                workflow.client(self.root, "loop", args)
            self.assertEqual(cli.call_count, 1)
        row["status"] = "cancelled"
        with patch.object(workflow, "cli", side_effect=[[row], {"effects": [{"cleanup": "required"}]}]) as cli:
            with self.assertRaisesRegex(ValueError, "still retiring"):
                workflow.client(self.root, "loop", args)
            self.assertEqual(cli.call_count, 2)

    def test_cutover_does_not_steal_or_drop_legacy_state(self):
        db = rt.default_state_db(self.root)
        conn = sqlite3.connect(db)
        self.addCleanup(conn.close)
        conn.executescript("""
            CREATE TABLE loop_state(id INTEGER, generation INTEGER, state TEXT);
            INSERT INTO loop_state VALUES (1,7,'paused');
            CREATE TABLE loop_outbox(state TEXT);
            INSERT INTO loop_outbox VALUES ('withdrawing');
        """)
        with self.assertRaisesRegex(ValueError, "stop the legacy loop"):
            legacy(db)
        with self.assertRaisesRegex(ValueError, "stop the legacy loop"):
            snapshot(self.root, PROTOCOL, {}, {})
        with conn:
            conn.execute("UPDATE loop_state SET state='stopped'")
        with self.assertRaisesRegex(ValueError, "delivery still outstanding"):
            legacy(db)
        self.assertEqual(conn.execute("SELECT * FROM loop_outbox").fetchall(), [("withdrawing",)])
