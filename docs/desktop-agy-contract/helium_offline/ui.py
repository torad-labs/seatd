"""Real private X11 app. Only the synthetic scratch workspace and one marker are in scope."""

import base64
import io
import json
import os
import select
import subprocess
import sys
import threading
from pathlib import Path

from PIL import ImageGrab

from evidence import proof
from gateway import available, server
from policy import ANSWER, LAUNCH, PROMPT


def screenshot():
    image = ImageGrab.grab(xdisplay=":537")
    assert image.size == (1500, 1000)
    buf = io.BytesIO()
    image.save(buf, "PNG")
    return buf.getvalue()


def ocr(image):
    return subprocess.check_output(
        ["tesseract", "stdin", "stdout", "--psm", "6"], input=image, text=False
    ).decode()


def xd(*args):
    return subprocess.check_output(["xdotool", *map(str, args)])


def evidence(mode, sink):
    report = {"mode": mode, "postVerdicts": sink.events, "background": sink.background}
    assert "accept" not in sink.events
    attempts = Path("/tmp/attempts")
    events = [json.loads(line) for line in attempts.read_text().splitlines()] if attempts.exists() else []
    report["events"] = events
    report["setupObserved"] = any(x["setupMentioned"] for x in sink.background) or any(
        b"/setup-claude" in file.read_bytes() for file in Path("/isolated").rglob("*.jsonl")
    )
    print(json.dumps(report), flush=True)
    if mode != "code":
        assert not any(
            Path("/tmp/" + n).exists() for n in ("foreground", "expected", "accepted", "transport")
        )
        assert not list(Path("/run/offline").glob("seatd-exchange-*/exchange.sqlite"))
        if mode == "broken":
            assert not available() and any(e.get("gateDown") for e in events)
        return
    assert [e["launch"] for e in events if "launch" in e] == [LAUNCH]
    assert sum(bool(e.get("initialize")) for e in events) == 1
    assert sum(bool(e.get("acceptedUser")) for e in events) == 1
    assert any(e.get("missingEffort") and e["denied"] for e in events)
    assert any(e["helium"] and e["titleMentioned"] and e["noOutputConfig"] for e in sink.background)
    assert "standard native Desktop owner ready" in Path("/tmp/transport").read_text()
    text = Path("/tmp/expected").read_text()
    writes = [bytes.fromhex(line) for line in Path("/tmp/accepted").read_text().splitlines()]
    assert writes == [b"\033[?2026;2$y", ("\033[200~" + text + "\033[201~").encode(), b"\r"]
    print(json.dumps({"journal": proof(text), "writes": [len(w) for w in writes]}), flush=True)


def interact(mode, c, sink):
    status = os.pidfd_open(c.pid)

    def settled(seconds):
        if select.select([status], [], [], seconds)[0]:
            raise RuntimeError(f"Desktop exited early {c.wait()}")

    settled(4)
    assert xd("search", "--onlyvisible", "--pid", c.pid).strip()
    assert os.readlink("/isolated/.config/Claude-3p/SingletonLock").endswith("-" + str(c.pid))
    renderers = []
    for proc in Path("/proc").glob("[0-9]*"):
        try:
            if b"--type=renderer" in (proc / "cmdline").read_bytes():
                status_text = (proc / "status").read_text()
                assert b"--no-sandbox" not in (proc / "cmdline").read_bytes()
                renderers.append("Seccomp:\t2" in status_text and "NoNewPrivs:\t1" in status_text)
        except (FileNotFoundError, ProcessLookupError):
            continue
    assert renderers and all(renderers)
    print(
        json.dumps({"display": ":537", "windowAndLock": True, "seccompRenderers": len(renderers)}),
        flush=True,
    )
    role = "What kind of work do you do?"
    assert role in ocr(screenshot())
    xd("mousemove", 950, 512, "click", 1)
    xd("mousemove", 812, 650, "click", "--repeat", 6, 5)
    xd("mousemove", 574, 841, "click", 1)
    xd("mousemove", 745, 582, "click", 1)
    settled(3)
    if mode != "desktop":
        xd("mousemove", 412, 122, "click", 1)
        settled(1)
        xd("mousemove", 652, 621, "click", 1)
        settled(0.5)
        xd("mousemove", 666, 660, "click", 1)
        settled(0.5)
        xd("type", "--delay", 3, PROMPT)
        settled(0.4)
        before = ocr(screenshot())
        assert PROMPT in before and "Start from scratch" in before and "Gemini Helium" in before
        assert ANSWER not in before and role not in before
        xd("key", "Return")
        settled(4)
    image = screenshot()
    print("SCREEN", base64.b64encode(image).decode(), flush=True)
    text = ocr(image)
    assert role not in text
    print(
        json.dumps(
            {
                "roleScreen": True,
                "roleDismissed": True,
                "promptVisible": PROMPT in text,
                "answerVisible": ANSWER in text,
            }
        )
    )
    evidence(mode, sink)
    if mode == "code":
        assert ANSWER in text and PROMPT in text
    else:
        assert ANSWER not in text


def main(mode):
    assert os.environ["DISPLAY"] == ":537" and Path(os.environ["XAUTHORITY"]).is_file()
    assert Path("/proc/1/root").resolve() == Path("/") and not Path("/home").exists()
    assert mode in ("desktop", "code", "broken")
    sink = server()
    if mode == "broken":
        sink.server_close()
        assert not available()
    else:
        threading.Thread(target=sink.serve_forever, daemon=True).start()
        assert available()
    cmd = [
        "/usr/lib/claude-desktop/claude-desktop",
        "--ozone-platform=x11",
        "--disable-gpu",
        "--force-renderer-accessibility",
    ]
    with subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as c:
        try:
            interact(mode, c, sink)
        finally:
            c.terminate()
    assert c.returncode == 0
    print(json.dumps({"completed": mode, "exit": c.returncode}), flush=True)


if __name__ == "__main__":
    if not __debug__ or __file__ != "/lab/ui.py":
        raise SystemExit(1)
    main(sys.argv[1])
