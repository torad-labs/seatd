#!/usr/bin/python3
"""Offline compiled seatd-pipe validation. Execute with the symlink and expected resolved artifact paths."""

import hashlib
import json
import os
import pathlib
import subprocess
import sys
import tty

from exchange import PASTE, reply, send
from policy import LAUNCH, launch, native
from policy import control as valid

P = pathlib.Path


def digest(p):
    with open(p, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def fake(args):
    if args == ["models"]:
        print("gemini-helium-low\tGemini Helium (Low)")
        return
    if not native(args) or not os.isatty(0):
        raise SystemExit(64)
    tty.setraw(0)

    def receive(expected):
        actual = b""
        while len(actual) < len(expected):
            part = os.read(0, len(expected) - len(actual))
            assert part
            actual += part
        assert actual == expected
        with open("/tmp/accepted", "a") as stream:
            print(actual.hex(), file=stream)

    def draw(frame):
        os.write(1, ("\033[?2026h\033[H\033[2J" + frame.replace("\n", "\r\n") + "\033[?2026l").encode())

    border = "─" * 80
    editor = "\n".join(["demo", border, ">", border, "? for shortcuts   Gemini Helium · low"])
    os.write(1, b"\033[?2026$p")
    draw(editor)
    receive(b"\033[?2026;2$y")
    if not P("/tmp/foreground").exists():
        receive(b"/model")
        draw("Set a model, or run a single prompt on another model\n> /model\n" + border)
        receive(b"\r")
        draw(
            "demo\nSwitch Model\n> Gemini Helium (current)\n  Effort  ◉\n          low\nKeyboard: ↑/↓ navigate  ←/→ effort  enter select  esc go back"
        )
        receive(b"\r")
        draw(editor)
    reply(args[6], editor, receive, draw)
    receive(b"\x04\x04")


def inner(entry, real, library):
    assert __debug__ and os.environ["HOME"] == "/isolated" and not P("/run/user").exists()
    assert len(P("/proc/net/route").read_text().strip().splitlines()) == 1
    assert os.path.realpath(entry) == real
    assert launch(LAUNCH)
    cmd = [entry, "--agy", "--agy-bin=/lab/native.py", "--stands-in-for=/test/claude", *LAUNCH]
    result = {
        "entry": entry,
        "exeExpected": real,
        "libraryExpected": library,
        "netRoutes": 0,
        "symlink": os.path.islink(entry),
        "synthetic": True,
    }
    with subprocess.Popen(
        cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
    ) as child:
        session = None

        def control(key, payload):
            nonlocal session
            frame = dict(type="control_request", request_id=key, request=payload)
            assert valid(frame)
            print(json.dumps(frame), file=child.stdin, flush=True)
            for line in child.stdout:
                event = json.loads(line)
                if event.get("subtype") == "init":
                    assert event["model"] == "gemini-helium-low"
                    session = event["session_id"]
                assert event["type"] != "result"
                response = event.get("response", {})
                if response.get("request_id") == key:
                    assert response.get("subtype") == "success", str(response)[:420]
                    return response["response"]
            raise RuntimeError(child.stderr.read()[:1024])

        try:
            control("open", {"subtype": "initialize"})
            path = P("/proc") / str(child.pid)
            result["exe"] = os.readlink(path / "exe")
            assert result["exe"] == real and os.path.samefile(path / "exe", real)
            result["exeSha256"] = digest(path / "exe")
            maps = [
                line.split(None, 5)
                for line in (path / "maps").read_text().splitlines()
                if "libseatd_screen.so" in line
            ]
            assert maps and all(
                row[-1] == library and int(row[4]) == os.stat(library).st_ino for row in maps
            ), maps
            assert any("x" in row[1] for row in maps)
            result["mapped"] = sorted(set(row[-1] for row in maps))
            result["inode"] = int(maps[0][4])
            result["librarySha256"] = digest(library)
            response = control("pick", {"subtype": "set_model", "model": "claude-antigravity--gem-helium"})
            assert response == {
                "selected_model": "gemini-helium",
                "effort": "low",
                "source": "native_picker",
            }, response
            result["selection"] = response
            assert session
            result["turn"] = send(child, session)
            out, err = child.communicate()
            result["exit"] = child.returncode
            from evidence import PROMPT, proof

            result["journal"] = proof(PROMPT)
            result["standard"] = "standard native Desktop owner ready" in err
            assert result["standard"]
            trailing = [json.loads(line) for line in out.splitlines()]
            assert child.returncode == 0 and all(
                x.get("subtype") == "session_state_changed" and x["state"] == "idle" for x in trailing
            )
            result["acceptedHex"] = P("/tmp/accepted").read_text().splitlines()
            assert result["acceptedHex"] == [
                x.hex() for x in [b"\033[?2026;2$y", b"/model", b"\r", b"\r", PASTE, b"\r", b"\x04\x04"]
            ], result
            print(json.dumps(result, sort_keys=True))
        finally:
            if child.poll() is None:
                child.kill()


if __name__ == "__main__":
    if not __debug__ or __file__ != "/lab/native.py":
        raise SystemExit(1)
    fake(sys.argv[1:])
