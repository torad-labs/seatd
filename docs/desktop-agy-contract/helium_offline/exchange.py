"""The synthetic terminal owner only. Actual seatd-pipe observes the files and hooks."""

import json
import socket
from pathlib import Path

from policy import ANSWER, PROMPT

OWNER = "aaaaaaaa-1111-4444-bbbb-aaaaaaaaaaaa"
PASTE = ("\033[200~" + PROMPT + "\033[201~").encode()
SESSION = "bbbbbbbb-2222-4444-bbbb-bbbbbbbbbbbb"
REQUEST = "cccccccc-2222-4444-bbbb-bbbbbbbbbbbb"


def reply(folder, editor, receive, draw):
    def hook(event, **fields):
        payload = dict(hookEventName=event, conversationId=OWNER, **fields)
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as stream:
            stream.connect(str(Path(folder) / "hook.sock"))
            stream.sendall((json.dumps(payload) + "\n").encode())
            return json.loads(stream.makefile().readline())

    import select

    select.select([0], [], [])
    text = Path("/tmp/expected").read_text() if Path("/tmp/foreground").exists() else PROMPT
    receive(("\033[200~" + text + "\033[201~").encode())
    receive(b"\r")
    file = (
        Path.home()
        / ".gemini/antigravity-cli/brain"
        / OWNER
        / ".system_generated/logs/transcript_full.jsonl"
    )
    file.parent.mkdir(parents=True)
    user = dict(
        type="USER_INPUT",
        status="DONE",
        source="USER_EXPLICIT",
        step_index=0,
        content="<USER_REQUEST>\n" + text + "\n</USER_REQUEST>",
    )
    file.write_text(json.dumps(user) + "\n")
    draw(editor.replace("? for shortcuts", "esc to cancel"))
    hook("PreInvocation")
    planner = dict(
        type="PLANNER_RESPONSE",
        status="DONE",
        source="MODEL",
        step_index=1,
        content=ANSWER,
        model="gemini-helium-low",
    )
    with file.open("a") as transcript:
        print(json.dumps(planner), file=transcript)
    hook("Stop", fullyIdle=True, terminationReason="NO_TOOL_CALL", stepIdx=1, finalModelOutput=ANSWER)
    draw(editor)


def send(child, session):
    frame = dict(
        type="user",
        uuid=REQUEST,
        session_id=session,
        parent_tool_use_id=None,
        client_platform="desktop_app",
        timestamp="2026-12-01T00:00:00Z",
        message=dict(role="user", content=[dict(type="text", text=PROMPT)]),
    )
    print(json.dumps(frame), file=child.stdin, flush=True)
    visible = []
    for line in child.stdout:
        event = json.loads(line)
        if event["type"] == "assistant":
            visible.extend(t.get("text") for t in event["message"]["content"] if t["type"] == "text")
        if event["type"] == "result":
            assert event["user_message_uuid"] == REQUEST and event["is_error"] is False
            assert visible == [ANSWER], visible
            return dict(assistant=visible, correlated=True, terminal="success")
    raise AssertionError("no terminal response")
