"""Deterministic Codex app-server peer for the disposable seatd integration, never a model."""
import json
from pathlib import Path
import sys

place = Path(__file__).resolve().parents[1]
assert (place / ".cutover-test").is_file()
assert Path.cwd() == place / "repo"


def send(**message):
    print(json.dumps(message), flush=True)


for line in sys.stdin:
    req = json.loads(line)
    method = req["method"]
    if method in ("initialize", "model/list"):
        send(id=req["id"], result={})
    elif method == "thread/start":
        send(id=req["id"], result={"thread": {"id": "fixture"}})
    elif method == "turn/start":
        brief = json.loads(req["params"]["input"][0]["text"])
        assert "careful" not in brief["prompt"], "edited version ran after rollback"
        calls = place / "calls"
        channel = "research-room-0123456789abcdef"
        done = calls.exists()
        if done:
            assert channel in brief["inputs"][0] and "read room" in brief["inputs"][0]
        with calls.open("a") as log:
            log.write(brief["requestId"] + "\n")
        final = "research-room-fedcba9876543210"
        output = dict(done=done, channel=final if done else channel, next_step="read room", evidence="synthetic")
        turn = {"id": "turn", "status": "completed"}
        send(id=req["id"], result={"turn": turn})
        send(method="item/agentMessage/delta", params=dict(threadId="fixture", turnId="turn", delta=json.dumps(output)))
        send(method="turn/completed", params=dict(threadId="fixture", turn=turn))
