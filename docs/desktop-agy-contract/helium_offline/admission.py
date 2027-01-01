"""Validate the provider-bound request, including its purpose and exact editor contents."""

import re
from pathlib import Path

from policy import decode
from wrapper import digest

PATH = "/v1beta/models/gemini-helium:streamGenerateContent?alt=sse"
LOW = {"includeThoughts": True, "thinkingLevel": "LOW"}
TOOLS = "9185ccec74cf606ec82ba68ca74b2b0d53f5a9086c5236640e8ecb82ce758d4d"
CONFIG = "6a62f38de967d89613404d1db2775728cb4d2534244fb5ba046d1a1e0fc4fba9"
SUFFIX = "c88ec2ec1c68a263420e12722ea8f493585dcfb2678740fa0c69d2ff4514d3a9"
UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"


def examine(path, raw, expected):
    if path != PATH:
        return "route"
    try:
        body = decode(raw)
        if body["generationConfig"]["thinkingConfig"] != LOW:
            return "effort"
        if set(body) != {"tools", "systemInstruction", "contents", "labels", "generationConfig"}:
            return "purpose"
        if digest(body["generationConfig"]) != CONFIG:
            return "config"
        (turn,) = body["contents"]
        (part,) = turn["parts"]
        if turn["role"] != "user" or set(turn) != {"role", "parts"} or set(part) != {"text"}:
            return "turn"
        prefix = "<USER_REQUEST>\n" + expected + "\n</USER_REQUEST>"
        if not part["text"].startswith(prefix):
            return "input"
        suffix = part["text"][len(prefix) :]
        if [len(k) for k in re.findall("[0-9]+", suffix)] != [4, 2, 2, 2, 2, 2]:
            return "timestamp"
        if digest(re.sub("[0-9]+", "#", suffix)) != SUFFIX:
            return "metadata"
        if digest(body["tools"]) != TOOLS:
            return "tools"
        if not origin_fields(body["labels"], part["text"]):
            return "labels"
        if not system_prompt(body["systemInstruction"]):
            return "system"
        return "allow"
    except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
        return "invalid"


def system_prompt(value):
    import json

    text = json.dumps(value, sort_keys=True)
    replaced = re.sub(UUID, "UUID", text)
    clean = re.sub(r"[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{2}:[0-9]{2}(:[0-9]{2})?", "CLOCK", replaced)
    return digest(clean) == "c5d5b3bd41222a997005e3037b593e0497c000ee7194ae3b35367d7c738b3896"


def origin_fields(labels, prefix):
    ids = ("cascade_id", "root_cascade_id", "trajectory_id")
    if (
        not all(re.fullmatch(UUID, labels[k]) for k in ids)
        or labels["cascade_id"] != labels["root_cascade_id"]
    ):
        return False
    if not re.fullmatch(UUID + "-0", labels["request_id"]):
        return False
    transcript = (
        Path.home()
        / ".gemini/antigravity-cli/brain"
        / labels["cascade_id"]
        / ".system_generated/logs/transcript_full.jsonl"
    )
    (row,) = map(decode, transcript.read_bytes().splitlines())
    if (
        row["type"] != "USER_INPUT"
        or row["content"] != prefix
        or row.get("step_index") != 0
        or row.get("source") != "USER_EXPLICIT"
        or row.get("status") != "DONE"
    ):
        return False
    return (
        digest({k: v for k, v in labels.items() if k not in ids and k != "request_id"})
        == "54bfb37d38f5b5f5fe537005dd85fe80af7676757be6b2aacc0ca067b908d99a"
    )
