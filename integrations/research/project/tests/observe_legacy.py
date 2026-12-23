"""Drive only the pinned legacy fixture in a disposable checkout. Never use an installed session."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

archive = Path(sys.argv[1]).resolve()
root = Path.cwd()
if not (root.parent / ".cutover-test").is_file() or (root / ".git").exists():
    raise RuntimeError("expected an empty cutover fixture")
sys.path.insert(0, str(archive / "scripts"))
import research_loop as old

# Only the baseline under test owns a delivery endpoint. It is not a real inbox.
class Inbox:
    state = "working"
    deliveries = []

    def resolve(self, session):
        return "fixture"

    def agent(self, seat):
        return dict(state=self.state, pending_messages=0, seat=seat)

    def wake(self, seat, message_id, text):
        assert message_id not in self.deliveries
        self.deliveries.append(message_id)


def observe():
    command = [sys.executable, "-I", "-B", "scripts/research_workflow.py", "loop"]
    output = subprocess.check_output(command, input=json.dumps(dict(session="fixture", action="observe")).encode())
    return json.loads(output)


old.CONFINE = False  # As in the legacy suite: only the reviewed fixture is executed.
(root / "loop").mkdir()
shutil.copy(archive / "tests/fixtures/loop_workflow.py", root / "loop/workflow.py")
for args in (["init", "-q"], ["add", "loop/workflow.py"], ["-c", "user.name=Test", "-c",
             "user.email=test@example.invalid", "commit", "-qm", "legacy fixture"]):
    subprocess.run(["git", *args], check=True)
inbox = Inbox()
loop = old.Loop(root, inbox)
try:
    store = loop.store
    generation = store.bind("fixture", "fixture", None, "test", None)
    assert store.published(generation, "test", os.getpid(), None)
    loop.step()
    check = observe()
    assert check["matched"] and not inbox.deliveries, (check, store.events(2) if not check["matched"] else None)
    store.add_handoff(generation, "read receipt", "test")
    store.add_wait(generation, "file", "complete", None, "fixture", None)
    (root / "complete").write_text("done")
    channel = "research-room-0011223344556677"
    path = old.state_dir(root) / (channel + "-result.json")
    path.write_text(json.dumps(dict(ok=False, completion_channel=channel, mode="room", error="synthetic")))
    inbox.state = "idle"
    loop.step()
    assert len(inbox.deliveries) == 1
    before = store.conn.total_changes
    result = observe()
    assert result["matched"] and result["decisions"] == 2 and result["deliveries"] == 1, result
    assert store.conn.total_changes == before and len(inbox.deliveries) == 1
    assert store.seen_receipts(generation) == {channel}
    # Operators can compare before installing the MCP or switching branches.
    report = subprocess.check_output([sys.executable, "-I", "-B", "scripts/research_workflow_observation.py",
                                      str(old.rt.default_state_db(root)), "--generation", str(generation)])
    standalone = json.loads(report)
    assert all(result[k] == value for k, value in standalone.items()) and len(inbox.deliveries) == 1
    print("legacy observation:", standalone)
    assert store.transition("stopped", "isolated cutover", generation, "fixture")
finally:
    loop.store.close()
