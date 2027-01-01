#!/usr/bin/python3 -I
"""Run the offline lab in a fresh Linux namespace with no inherited input."""

import hashlib
import json
import os
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
CLI = "2.1.358/b6c7bb2d1f4e/claude"
PIN = {
    "seatd-pipe": "61efefb972340107fe84949ca6d36c4dab3893301651d0d13f968b47606ea468",
    "libseatd_screen.so": "0f4adfa47f680d9ef203df8cd2fe0e90237ba19886659662ca30f9ad8e17a886",
    "claude": "b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5",
    "claude-desktop": "dd5deec435ff0a35aeb78ae11eaebcf2805aa36c7dee606267ed6299bd5af890",
    "app.asar": "8ea4efa264c15b0ef35dcc16a95bc3f77c5f29e5a2a4d0cb7e174967baa4b63a",
    "ion-dist.asar": "a8a0e1d8cf8704c778ba59615a41fe8c000df180530e9f3e19828da3d78594ff",
}


def pinned(path):
    mode = path.stat().st_mode
    if not stat.S_ISREG(mode) or not mode & 0o100 or mode & 0o6022:
        raise SystemExit("unexpected executable mode")
    with path.open("rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() != PIN[path.name]:
            raise SystemExit("executable hash mismatch")
    return str(path)


NS = ("net", "pid", "mnt", "ipc", "uts", "user")


def namespaces():
    return {n: os.readlink("/proc/self/ns/" + n) for n in NS}


def command(mode, scratch):
    pipe = (Path.home() / ".local/bin/seatd-pipe").resolve(strict=True)
    cli = Path.home() / ".config/claude-splice/Claude-3p/claude-code" / CLI
    return [
        "/usr/bin/unshare",
        "--map-current-user",
        "--keep-caps",
        "--mount",
        "--net",
        "--ipc",
        "--uts",
        "--pid",
        "--fork",
        "--kill-child",
        "--mount-proc",
        "--propagation",
        "private",
        "/usr/bin/python3",
        "-I",
        "-B",
        str(HERE / "isolate.py"),
        mode,
        str(scratch),
        json.dumps(namespaces()),
        pinned(pipe),
        pinned(pipe.with_name("libseatd_screen.so")),
        pinned(cli) if mode != "checks" else "-",
    ]


if __name__ == "__main__":
    if not __debug__ or len(sys.argv) != 2 or sys.argv[1] not in ("desktop", "checks", "broken", "code"):
        raise SystemExit("use desktop, checks, broken or code")
    with tempfile.TemporaryDirectory(prefix="helium-synthetic-") as tmp:
        result = subprocess.run(
            command(sys.argv[1], Path(tmp)),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            env={"PATH": "/usr/bin"},
            stdin=subprocess.DEVNULL,
            close_fds=True,
        )
    assert not Path(tmp).exists()
    sys.stdout.buffer.write(result.stdout)
    print(json.dumps(dict(rootRemoved=True, exit=result.returncode)))
    sys.exit(result.returncode)
