"""Correlate the installed adapter's observations with edge evidence."""

import json
import sqlite3
from pathlib import Path

from exchange import ANSWER, OWNER, PROMPT


def proof(expected):
    (db,) = Path("/run/offline").glob("seatd-exchange-*/exchange.sqlite")
    with sqlite3.connect("file:" + str(db) + "?mode=ro", uri=True) as cx:
        rows = [
            (op, phase, alias, json.loads(data))
            for op, phase, alias, data in cx.execute(
                "SELECT operation,phase,correlation,data FROM exchange ORDER BY seq"
            )
        ]
    (model,) = [d["selectedModel"] for op, ph, _, d in rows if op == "ready"]
    assert model == "gemini-helium-low"
    exchanges = [
        (op, ph, alias, d)
        for op, ph, alias, d in rows
        if op in ("submit", "inputReceipt", "ownerRead", "terminal")
    ]
    assert [(op, ph) for op, ph, _, _ in exchanges] == [
        ("submit", "attempt"),
        ("submit", "transferring"),
        ("inputReceipt", "observation"),
        ("ownerRead", "observation"),
        ("terminal", "outcome"),
    ]
    (alias,) = {key for _, _, key, _ in exchanges}
    _, _, (_, _, _, receipt), (_, _, _, read), (_, _, _, terminal) = exchanges
    assert receipt == {"step": 0, "source": "native_transcript", "members": [alias]}
    assert read["step"] == 0
    assert (
        terminal["status"] == "success"
        and terminal["evidence"] == "stop_and_planner"
        and terminal["step"] == 1
    )
    file = (
        Path.home()
        / ".gemini/antigravity-cli/brain"
        / OWNER
        / ".system_generated/logs/transcript_full.jsonl"
    )
    user, reply = map(json.loads, file.read_bytes().splitlines())
    assert (
        user["type"] == "USER_INPUT"
        and user["content"] == "<USER_REQUEST>\n" + expected + "\n</USER_REQUEST>"
    )
    assert reply["type"] == "PLANNER_RESPONSE" and reply["content"] == ANSWER
    assert expected.endswith(PROMPT)
    return dict(
        ready=model,
        submit=exchanges[0][3]["lengths"],
        oneCorrelation=True,
        userStep=0,
        syntheticOwner=True,
        plannerStep=1,
        evidence=terminal["evidence"],
        status=terminal["status"],
    )
