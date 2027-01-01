"""Exact offline fixture contracts. There is deliberately no upstream client."""

import json
import re
from pathlib import Path

MODEL = "claude-antigravity--gem-helium"
NATIVE = "gemini-helium"
PROMPT = "PRIVATE_HELIUM_CHECK"
ANSWER = "OFFLINE_RETURN_973"
LAUNCH = ["--model", MODEL, "--effort", "low"]
BODY = {
    "model": MODEL,
    "output_config": {"effort": "low"},
    "max_tokens": 8,
    "messages": [{"role": "user", "content": PROMPT}],
}


def pairs(items):
    result = {}
    for name, value in items:
        if name in result:
            raise ValueError("duplicate field")
        result[name] = value
    return result


def decode(raw):
    def invalid(_):
        raise ValueError("nonfinite number")

    return json.loads(raw.decode("utf-8"), object_pairs_hook=pairs, parse_constant=invalid)


def decision(raw):
    try:
        body = decode(raw)
        if type(body) is not dict:
            return "shape"
        if body.get("model") != MODEL:
            return "model"
        if body.get("output_config") != {"effort": "low"}:
            return "effort"
        if body != BODY or type(body["max_tokens"]) is not int:
            return "body"
        return "accept"
    except (ValueError, RecursionError):
        return "syntax"


def launch(args):
    return args == LAUNCH


def native(args):
    if args[:5] != ["--no-server", "--model", NATIVE, "--effort", "low"] or len(args) != 9:
        return False
    return all(
        args[i] == "--add-dir"
        and re.fullmatch("/run/offline/seatd-pipe-" + name + "-[0-9a-f-]{36}", args[i + 1])
        and Path(args[i + 1]).is_dir()
        and Path(args[i + 1]).resolve() == Path(args[i + 1])
        for i, name in [(5, "launches"), (7, "mcp")]
    )


def control(frame):
    if type(frame) is not dict or set(frame) != {"type", "request_id", "request"}:
        return False
    return (
        frame["type"] == "control_request"
        and isinstance(frame["request_id"], str)
        and re.fullmatch(r"[A-Za-z0-9_-]{1,64}", frame["request_id"]) is not None
        and frame["request"] in ({"subtype": "initialize"}, {"subtype": "set_model", "model": MODEL})
    )


SCRATCH = re.compile(
    r"/isolated/\.config/Claude-3p/scratch-workspaces/[a-f0-9-]{36}/[a-f0-9-]{36}/scratch-[a-f0-9-]+"
)
REMINDER = "78df278db951aa26238fd820ae5d01d7d4ea2f59f7c226e3032d52b2e17f569e"


def user(frame, cwd, session):
    from datetime import datetime
    from hashlib import sha256
    from uuid import UUID

    if not SCRATCH.fullmatch(cwd):
        return False
    if set(frame) != {
        "type",
        "uuid",
        "session_id",
        "parent_tool_use_id",
        "client_platform",
        "timestamp",
        "message",
    }:
        return False
    if (
        frame["type"] != "user"
        or frame["client_platform"] != "desktop_app"
        or frame["parent_tool_use_id"] is not None
    ):
        return False
    if "local_" + str(frame["session_id"]) != session:
        return False
    try:
        for name in ["uuid", "session_id"]:
            if type(frame[name]) is not str or str(UUID(frame[name])) != frame[name]:
                return False
        if not datetime.fromisoformat(frame["timestamp"]).tzinfo:
            return False
    except (ValueError, TypeError):
        return False
    message = frame["message"]
    if type(message) is not dict or set(message) != {"role", "content"} or message["role"] != "user":
        return False
    parts = message["content"]
    if type(parts) is not list or len(parts) != 2 or parts[1] != {"type": "text", "text": PROMPT}:
        return False
    first = parts[0]
    if type(first) is not dict or set(first) != {"type", "text"} or first["type"] != "text":
        return False
    text = first["text"]
    return (
        type(text) is str
        and cwd in text
        and sha256(text.replace(cwd, "SCRATCH").encode()).hexdigest() == REMINDER
    )
