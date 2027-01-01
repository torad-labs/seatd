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
AGY = Path.home() / ".local/bin/agy"
MARKER = Path.home() / ".gemini/antigravity-cli/cache/onboarding.json"
PIN = {
    "agy": "aecc6f5f38c7b8176a3b8ce4e5bf43f400a07a23d81cd892cb24cfcf73ab2eb6",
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


def verified_marker(path):
    if not path.is_file() or path.is_symlink() or path.resolve() != path or path.stat().st_size > 256:
        raise ValueError("unexpected onboarding marker")
    data = path.read_bytes()
    if (
        hashlib.sha256(data).hexdigest()
        != "0a15333421e0fc20a7ce66f36a003e53b3c2ec97ec07ce355445d33da60ee8a6"
    ):
        raise ValueError("already completed, pinned onboarding record required")
    keys = ("consumerOnboardingComplete", "enterpriseOnboardingComplete", "onboardingComplete")
    record = json.loads(data)
    assert set(record) == set(keys) and all(record[k] is True for k in keys)
    st = path.stat()
    return (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)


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
        pinned(AGY) if mode.startswith("native") else "-",
        str(MARKER) if mode in ("native", "native-egress") else "-",
        pinned(cli) if mode != "checks" else "-",
    ]


if __name__ == "__main__":
    if (
        not __debug__
        or len(sys.argv) != 2
        or sys.argv[1]
        not in ("desktop", "checks", "broken", "code", "native", "native-fresh", "native-egress")
    ):
        raise SystemExit("use desktop, checks, broken, code, native, native-egress or native-fresh")
    marker = verified_marker(MARKER) if sys.argv[1] in ("native", "native-egress") else None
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
    sys.stdout.buffer.write(result.stdout)
    if marker is not None:
        print(json.dumps(dict(sourceMarkerUnchanged=marker == verified_marker(MARKER))))
    assert not Path(tmp).exists()
    print(json.dumps(dict(rootRemoved=True, exit=result.returncode)))
    sys.exit(result.returncode)
