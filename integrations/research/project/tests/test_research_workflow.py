"""Synthetic checkout only. Never touch a project's experiments, approvals, sessions or ops DB."""
import hashlib
import json
import os
from pathlib import Path
import shutil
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


class Seatd:
    """The seatd CLI at its edge: holds each run and asks for what research.ts asks for next."""

    def __init__(self):
        self.runs = {}
        self.cut_at = ""

    def __call__(self, root, action, *args):
        if action == self.cut_at:
            self.cut_at = ""
            raise ValueError("cut short at " + action)
        return getattr(self, action)(root, *args)

    def list(self, root):
        return list(self.runs)

    def show(self, root, run):
        return json.loads(json.dumps(self.runs[run]))

    def build(self, root, source, *args):
        plan = {"source": (root / source).read_text()}
        Path(args[args.index("-o") + 1]).write_text(json.dumps(plan))

    def check(self, root, *args):
        return {"ok": True}

    def run(self, root, plan, subject, *args):
        run = args[args.index("--id") + 1]
        assert run not in self.runs
        objective = json.loads(Path(args[args.index("--objective") + 1]).read_text())
        self.runs[run] = {"plan": Path(plan).read_text(), "objective": objective, "history": {"entries": []}}
        self.ask(run, "snapshot")

    def cancel(self, root, run):
        self.runs[run]["cut"] = {"phase": "closed", "disposition": "invalidated"}

    def answer(self, root, run, path):
        receipt = json.loads(Path(path).read_text())
        assert receipt["request"] == self.runs[run]["cut"]["request"]
        self.runs[run]["history"]["entries"].append({"input": {"kind": "receipt", "receipt": receipt}})
        outcome, fields = receipt["outcome"], receipt["fields"]
        if outcome == "snapshot.done":
            self.ask(run, {"framing": "framing", "wake": "turn", "pause": "pause"}[fields["outcome"]])
        elif outcome == "framing.done":
            self.ask(run, "confirm")
        elif outcome == "turn.done" and fields["done"]:
            self.ask(run, "final-receipt")
        elif outcome == "final-receipt.done":
            disposition = "success" if fields["ok"] else "failure"
            self.runs[run]["cut"] = {"phase": "closed", "disposition": disposition}
        else:
            self.ask(run, "snapshot")

    def ask(self, run, action):
        operation = f"{action}-{len(self.runs[run]['history']['entries'])}"
        self.runs[run]["cut"] = {"phase": "sent", "request": {"operation": operation, "action": action}}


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
        run = dict(id="synthetic", cut=dict(phase="sent", request=dict(operation="op1", action="framing")))
        meta = dict(binding=binding)
        folder = root.parent / "run"
        folder.mkdir()
        verdict(root, True)
        with self.assertRaisesRegex(ValueError, "uncommitted"):
            workflow.resolve(root, run, "sync_approval", PROTOCOL, folder, meta)
        with self.assertRaisesRegex(ValueError, "only a paused"):
            workflow.resolve(root, run, "resume", PROTOCOL, folder, meta)
        commit(root, APPROVAL)
        answers = []

        def cli(_root, action, *args):
            if action == "answer":
                answers.append(json.loads(Path(args[1]).read_text()))

        with patch.object(workflow, "cli", cli):
            workflow.resolve(root, run, "sync_approval", PROTOCOL, folder, meta)
        self.assertEqual([answer["fields"] for answer in answers], [{"approved": True}])
        prior = {"valid": True, "approval": meta["approval_sha256"]}
        self.assertFalse(framing(root, PROTOCOL, prior)[0]["human_decision_pending"])
        path = root / PROTOCOL
        path.write_text(path.read_text().replace("Synthetic hypotheses", "Changed hypotheses"))
        self.assertTrue(framing(root, PROTOCOL, prior)[0]["human_decision_pending"])
        with self.assertRaisesRegex(ValueError, "framing changed"):
            workflow.resolve(root, run, "sync_approval", PROTOCOL, folder, meta)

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

    def use_seatd(self):
        source = Path(workflow.__file__).resolve().parents[1]
        for name in ("scripts", ".seatd"):
            shutil.copytree(source / name, self.root / name)
        seatd = Seatd()
        self.enterContext(patch.object(workflow, "cli", seatd))
        return seatd

    def call(self, tool, action, **args):
        return workflow.client(self.root, tool, dict(action=action, session="fixture", run_id="trial",
                                                     execute=True, **args))

    def answer_turn(self, seatd, opened, **fields):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "receipt.json"
            path.write_text(json.dumps(dict(request=opened["request"], application="turn",
                                            outcome="turn.done", fields=fields)))
            seatd(self.root, "answer", opened["id"], str(path))

    def approved_turn(self):
        self.call("loop", "start", protocol_path=PROTOCOL)
        verdict(self.root, True)
        commit(self.root, APPROVAL)
        return self.call("loop", "sync_approval")

    def test_a_turn_with_work_left_leads_to_the_next_turn(self):
        seatd = self.use_seatd()
        turn = self.approved_turn()
        self.assertEqual(turn["pending"], "turn")
        self.answer_turn(seatd, turn, done=False, channel=CHANNEL, next_step="Read the room", evidence="room")

        waiting = self.call("loop", "resume")
        path = rt.completion_path(signals.signals_dir_for_experiment(self.root, FIXTURE_EXP_ID), CHANNEL)
        self.assertEqual((waiting["pending"], waiting["waiting_for"]), ("snapshot", str(path)))
        path.write_text(json.dumps(dict(completion_channel=CHANNEL, ok=True, mode="room")))

        second = self.call("loop", "resume")
        self.assertEqual(second["pending"], "turn")
        self.assertNotEqual(second["request"], turn["request"])
        brief = second["receipts"][-1]["fields"]["brief"]
        self.assertIn("Read the room", brief)
        self.assertIn(CHANNEL, brief)
        with self.assertRaisesRegex(ValueError, "waits for turn"):
            self.call("loop", "resume")

    def finish_with_a_supervisor(self, ok):
        """End the run's one turn with a supervisor at work, whose receipt then lands."""
        seatd = self.use_seatd()
        turn = self.approved_turn()
        self.answer_turn(seatd, turn, done=True, channel=CHANNEL, next_step="", evidence="room")
        waiting = self.call("loop", "resume")
        path = rt.completion_path(signals.signals_dir_for_experiment(self.root, FIXTURE_EXP_ID), CHANNEL)
        self.assertEqual((waiting["pending"], waiting["waiting_for"]), ("final-receipt", str(path)))
        path.write_text(json.dumps(dict(completion_channel=CHANNEL, ok=ok, mode="room")))

    def test_a_done_turn_ends_the_run_once_its_supervisor_succeeded(self):
        self.finish_with_a_supervisor(True)
        self.assertEqual(self.call("loop", "resume")["status"], "end")

    def test_a_failed_supervisor_aborts_the_run(self):
        self.finish_with_a_supervisor(False)
        self.assertEqual(self.call("loop", "resume")["status"], "abort")

    def test_a_done_turn_with_no_supervisor_ends_the_run(self):
        seatd = self.use_seatd()
        self.answer_turn(seatd, self.approved_turn(), done=True, channel="", next_step="", evidence="probe")
        self.assertEqual(self.call("loop", "resume")["status"], "end")

    def test_a_final_receipt_does_not_carry_across_a_framing_change(self):
        self.finish_with_a_supervisor(True)
        path = self.root / PROTOCOL
        path.write_text(path.read_text().replace("Synthetic hypotheses", "Changed hypotheses"))
        self.assertEqual(self.call("loop", "resume")["status"], "abort")

    def test_the_same_label_finishes_a_start_that_was_cut_short(self):
        seatd = self.use_seatd()
        for step in ("run", "answer"):
            seatd.cut_at = step
            with self.assertRaisesRegex(ValueError, "cut short at " + step):
                self.call("loop", "start", protocol_path=PROTOCOL)
        started = self.call("loop", "start", protocol_path=PROTOCOL)
        self.assertEqual(started["pending"], "framing")
        self.assertEqual(self.call("loop", "start", protocol_path=PROTOCOL), started)
        self.assertEqual(list(seatd.runs), [started["id"]])

    def test_apply_and_rollback_replace_the_run_with_one_on_the_other_plan(self):
        seatd = self.use_seatd()
        turn = self.approved_turn()
        self.assertEqual(self.call("loop_workflow", "apply")["replaced"], None)
        self.assertEqual(list(seatd.runs), [turn["id"]])
        self.answer_turn(seatd, turn, done=False, channel="", next_step="Try the second probe", evidence="probe")

        source = self.root / workflow.SOURCE
        source.write_text(source.read_text() + "// edited")
        applied = self.call("loop_workflow", "apply")
        self.assertEqual(applied["replaced"], turn["id"])
        self.assertIn("edited", seatd.runs[applied["id"]]["plan"])
        self.assertEqual(seatd.runs[turn["id"]]["cut"]["phase"], "closed")
        # The approval and the handoff came along, so the replacement opens the next turn.
        self.assertEqual(applied["pending"], "turn")
        self.assertIn("Try the second probe", applied["receipts"][-1]["fields"]["brief"])

        seatd.cut_at = "run"
        with self.assertRaisesRegex(ValueError, "cut short at run"):
            self.call("loop_workflow", "rollback")
        restored = self.call("loop", "start", protocol_path=PROTOCOL)
        self.assertEqual((restored["digest"], restored["pending"]), (turn["digest"], "turn"))
        self.assertNotIn("edited", seatd.runs[restored["id"]]["plan"])
        self.assertEqual(seatd.runs[applied["id"]]["cut"]["phase"], "closed")
        with self.assertRaisesRegex(ValueError, "no earlier plan"):
            self.call("loop_workflow", "rollback")

    def test_a_run_recorded_before_runs_could_be_replaced_still_changes_plan_and_back(self):
        seatd = self.use_seatd()
        turn = self.approved_turn()
        folder = rt.default_state_db(self.root).parent / "workflows" / turn["id"]
        record = json.loads((folder / "meta.json").read_text())
        older = {key: value for key, value in record.items() if key not in ("run", "attempt", "replaces")}
        (folder / "meta.json").write_text(json.dumps(older))
        (folder / f"{turn['digest']}.objective.json").unlink()
        (folder / "objective.json").write_text(json.dumps({"written": "earlier"}))

        self.assertEqual(self.call("loop", "status")["id"], turn["id"])
        source = self.root / workflow.SOURCE
        source.write_text(source.read_text() + "// edited")
        applied = self.call("loop_workflow", "apply")
        self.assertEqual(applied["replaced"], turn["id"])
        self.assertEqual(seatd.runs[applied["id"]]["objective"], workflow.OBJECTIVE)
        restored = self.call("loop_workflow", "rollback")
        self.assertEqual(restored["digest"], turn["digest"])
        self.assertEqual(seatd.runs[restored["id"]]["objective"], {"written": "earlier"})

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

    def test_cutover_refuses_running_run_in_checkout(self):
        args = dict(action="start", session="fixture", run_id="trial", execute=True, protocol_path=PROTOCOL)
        prefix = "research-" + rt.state_db_path(self.root).parent.name + "-"
        other = prefix + "another-run"
        with patch.object(workflow, "cli", side_effect=[[other], {"cut": {"phase": "sent"}}]) as cli:
            with self.assertRaisesRegex(ValueError, "already running"):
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
