"""A disposable terminal leader and a genuinely detached, quiet session writer.

Only scripts/systemd-acceptance/accept-systemd-scopes.ts launches this fixture. Its
bounded lifetime and the runner's exact-scope cleanup are independent backstops against
orphaned work.
"""

import datetime
import json
import os
import pathlib
import signal
import sys
import time


ROOT = pathlib.Path(os.environ["SCOPE_PROOF_ROOT"])
DEADLINE = time.monotonic() + 90
SESSION_IDS = ("first-session", "chosen-session")


def write_json(path, value):
    replacement = path.with_suffix(".pending")
    replacement.write_text(json.dumps(value))
    replacement.replace(path)


def make_transcripts():
    now = datetime.datetime.now(datetime.timezone.utc)
    day = ROOT / "sessions" / now.strftime("%Y/%m/%d")
    day.mkdir(parents=True)
    paths = []
    for session_id in SESSION_IDS:
        path = day / ("rollout-" + now.strftime("%Y-%m-%dT%H-%M-%S") + "-" + session_id + ".jsonl")
        records = [
            {"type": "session_meta", "payload": {"id": session_id, "timestamp": now.isoformat(), "cwd": str(ROOT)}},
            {"type": "response_item", "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": session_id + " detached reply"}]}},
        ]
        path.write_text("".join(json.dumps(record) + "\n" for record in records))
        paths.append(path)
    return paths


def writer(paths):
    # No PTY or stdio ownership: terminal-tree discovery cannot find this writer.
    for target in (0, 1, 2):
        descriptor = os.open("/dev/null", os.O_RDWR)
        os.dup2(descriptor, target)
        if descriptor > 2:
            os.close(descriptor)
    descriptors = [os.open(path, os.O_WRONLY | os.O_APPEND) for path in paths]
    write_json(ROOT / "writer.json", {"pid": os.getpid(), "session": os.getsid(0), "paths": [str(path) for path in paths]})
    counter = 0
    while time.monotonic() < DEADLINE and not (ROOT / "writer-exit").exists():
        if (ROOT / "cpu-start").exists() and not (ROOT / "cpu-stop").exists():
            # Roughly a 5% duty cycle: measurable quiet CPU without adding a load test.
            until = time.monotonic() + 0.005
            while time.monotonic() < until:
                counter = (counter * 33 + 17) % 2147483647
        time.sleep(0.095)
    for descriptor in descriptors:
        os.close(descriptor)
    os._exit(0)


def main():
    paths = make_transcripts()
    intermediary = os.fork()
    if intermediary == 0:
        os.setsid()
        if os.fork() == 0:
            writer(paths)
        os._exit(0)
    os.waitpid(intermediary, 0)
    write_json(ROOT / "leader.json", {"pid": os.getpid(), "intermediary": intermediary, "argv": sys.argv[1:]})
    signal.alarm(90)
    print("scope-proof-ready", flush=True)
    while time.monotonic() < DEADLINE:
        received = os.read(0, 1024)
        if not received or received.strip() == b"quit":
            break


main()
