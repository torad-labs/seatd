#!/usr/bin/python3
"""Desktop fixture entry. Reject every launch except the measured scratch session."""

import json
import os
import re
import subprocess
import sys
from hashlib import sha256
from pathlib import Path

from launcher import CLI
from policy import LAUNCH, MODEL, SCRATCH, decode, user

# Pinned opaque Desktop tool listings and settings. Only the scratch path varies.
FIXED = {
    9: "e772af0598cc4e249a8c594256bbea5db52f199abf8cfed66fd645aa11f47c8b",
    10: "98da74aabbfdefd2f3017f5eabbaa4592d542553ee9700418f4c8660280290a5",
    16: "167399f142c6bae3854b18e776b293798788a7e58381fe1f995432f41688ef86",
}
SETTINGS = "f362c43675d17086399593db522080d04d0292d5afb465d5394db3fa175e40ca"
INITIALIZE = "721b5ead9758e2a22aa46a0a4e2c7d37669b20aad3c382954e7984fbdd37a6e5"


def log(event):
    with Path("/tmp/attempts").open("a") as f:
        print(json.dumps(event), file=f)


def digest(data):
    return sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()


def allowed(args, cwd):
    cli = "/isolated/.config/Claude-3p/claude-code/" + CLI
    if (
        not SCRATCH.fullmatch(cwd)
        or len(args) != 22
        or args[:9]
        != [
            cli,
            "--output-format",
            "stream-json",
            "--verbose",
            "--input-format",
            "stream-json",
            "--effort=low",
            "--model=" + MODEL,
            "--permission-prompt-tool=stdio",
        ]
    ):
        return False
    if args[11:16] != [
        "--setting-sources=user,project,local",
        "--permission-mode=auto",
        "--include-partial-messages",
        "--await-initialize",
        "--managed-settings",
    ]:
        return False
    if args[17:21] != ["--thinking-display", "omitted", "--replay-user-messages", "--settings"]:
        return False
    if any(sha256(args[i].encode()).hexdigest() != pin for i, pin in FIXED.items()):
        return False
    try:
        settings = decode(args[21].encode())
        return (
            type(settings) is dict
            and settings.pop("permissions", None) == {"workingDirectoriesAsGiven": [cwd]}
            and digest(settings) == SETTINGS
        )
    except (ValueError, RecursionError):
        return False


def permitted(frame, cwd):
    if (
        type(frame) is not dict
        or set(frame) != {"type", "request_id", "request"}
        or frame["type"] != "control_request"
        or type(frame["request_id"]) is not str
        or not re.fullmatch(r"[a-zA-Z0-9_-]{1,90}", frame["request_id"])
    ):
        return False
    request = frame["request"]
    if type(request) is not dict:
        return False
    if request.get("subtype") == "initialize":
        if not SCRATCH.fullmatch(cwd):
            return False
        directory = Path(cwd)
        plugin = (
            Path("/isolated/.config/Claude-3p/local-agent-mode-sessions/skills-plugin")
            / directory.parent.name
            / directory.parent.parent.name
        )
        return (
            request.get("plugins") == [{"type": "local", "path": str(plugin)}]
            and digest({k: v for k, v in request.items() if k != "plugins"}) == INITIALIZE
        )
    return request in (
        {"subtype": "get_binary_version"},
        {"subtype": "mcp_status"},
        {"subtype": "list_permission_rules"},
    )


def main(args):
    cwd = os.getcwd()
    session = os.getenv("CLAUDE_CODE_HOST_SESSION_ID", "")
    if not allowed(args, cwd) or not re.fullmatch("local_[a-f0-9-]{36}", session):
        log({"denied": True, "missingEffort": not any(arg.startswith("--effort") for arg in args)})
        return 64
    from gateway import available

    if not available():
        log({"gateDown": True})
        return 65
    from checks import adversarial_launch

    adversarial_launch(args, cwd)
    Path("/tmp/foreground").touch(exist_ok=False)
    log({"launch": LAUNCH, "scratch": True, "mutationsDenied": True})
    real = Path("/release/agy").exists()
    cmd = [
        "/release/seatd-pipe",
        "--agy",
        "--agy-bin=/release/agy" if real else "--agy-bin=/lab/native.py",
        "--stands-in-for=" + args[0],
        *LAUNCH,
    ]
    bare = {
        k: v
        for k, v in os.environ.items()
        if k in ("LANG", "HOME", "USER", "XDG_RUNTIME_DIR", "PATH", "CLAUDE_CODE_HOST_SESSION_ID")
    }
    if real:
        from provider import environment

        bare.update(environment())
    initialized = False
    with (
        open("/tmp/transport", "w") as errors,
        subprocess.Popen(cmd, env=bare, cwd="/work", stdin=subprocess.PIPE, stderr=errors) as c,
    ):
        if real:
            from attribution import record

            proc = Path("/proc") / str(c.pid)
            witness = record(proc)
            assert witness["argv"] == cmd
            with Path("/tmp/pipe-owner").open("x") as f:
                json.dump(witness, f)
        for line in sys.stdin.buffer:
            frame = decode(line)
            if frame.get("type") == "control_request":
                name = frame["request"].get("subtype")
                if not permitted(frame, cwd) or (name == "initialize" and initialized):
                    log({"deniedControl": name})
                    print(
                        json.dumps(
                            dict(
                                type="control_response",
                                response=dict(
                                    request_id=frame["request_id"],
                                    subtype="error",
                                    error="offline fixture refused",
                                ),
                            )
                        ),
                        flush=True,
                    )
                    continue
                if name == "initialize":
                    initialized = True
                    from checks import adversarial_initialize

                    adversarial_initialize(frame, cwd)
                    log({"initialize": True, "mutationsDenied": True})
                    # The offline fixture provides no Desktop tools or plugins.
                    frame["request"] = {"subtype": name}
            elif frame.get("type") == "user":
                if not initialized or not user(frame, cwd, session) or not available():
                    log({"deniedUser": True})
                    break
                from checks import adversarial_user

                adversarial_user(frame, cwd, session)
                content = "".join(t["text"] for t in frame["message"]["content"])
                with Path("/tmp/expected").open("x") as h:
                    h.write(content)
                log({"acceptedUser": True, "blocks": 2, "mutationsDenied": True})
            else:
                continue
            c.stdin.write((json.dumps(frame) + "\n").encode())
            c.stdin.flush()
        c.stdin.close()
        return c.wait()


if __name__ == "__main__":
    if not __debug__ or __file__ != "/lab/wrapper.py":
        raise SystemExit(1)
    raise SystemExit(main(sys.argv[1:]))
