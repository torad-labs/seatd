"""Correlate the installed adapter's observations with edge evidence."""

import json
import sqlite3
from pathlib import Path

from exchange import ANSWER, OWNER, PROMPT


def proof(expected, real=False, egress=False):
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
    stages = [
        ("submit", "attempt"),
        ("submit", "transferring"),
        ("inputReceipt", "observation"),
        ("ownerRead", "observation"),
        ("terminal", "outcome"),
    ]
    observed = [(op, ph) for op, ph, _, _ in exchanges]
    terminal = observed == stages
    assert terminal or (real and observed == stages[:-1])
    (alias,) = {key for _, _, key, _ in exchanges}
    receipt, read = exchanges[2][3], exchanges[3][3]
    assert receipt == {"step": 0, "source": "native_transcript", "members": [alias]}
    assert read["step"] == 0
    if terminal:
        end = exchanges[-1][3]
        assert end["status"] == "success" and end["evidence"] == "stop_and_planner" and end["step"] == 1
    file = (
        Path.home()
        / ".gemini/antigravity-cli/brain"
        / OWNER
        / ".system_generated/logs/transcript_full.jsonl"
    )
    if real:
        (file,) = (Path.home() / ".gemini/antigravity-cli/brain").glob(
            "*/.system_generated/logs/transcript_full.jsonl"
        )
    user, reply = map(json.loads, file.read_bytes().splitlines())
    assert (
        user["type"] == "USER_INPUT"
        and user["source"] == "USER_EXPLICIT"
        and user["status"] == "DONE"
        and user["step_index"] == 0
    )
    wrapped = "<USER_REQUEST>\n" + expected + "\n</USER_REQUEST>"
    if real:
        assert user["content"].startswith(wrapped + "\n<ADDITIONAL_METADATA>")
    else:
        assert user["content"] == wrapped
    assert reply["type"] == "PLANNER_RESPONSE" and reply["source"] == "MODEL" and reply["status"] == "DONE"
    assert reply["step_index"] == 1 and reply["content"] == ANSWER and not reply.get("tool_calls")
    assert expected.endswith(PROMPT)
    stops = [data for op, _, _, data in rows if op == "stopHook"]
    unaddressed = real and "unaddressed result" in Path("/tmp/transport").read_text()
    report = dict(
        ready=model,
        submit=exchanges[0][3]["lengths"],
        oneCorrelation=True,
        userStep=0,
        syntheticOwner=not real,
        plannerStep=1,
        plannerReplyExact=True,
        stops=stops,
        unaddressed=unaddressed,
        terminal=terminal,
    )
    if terminal:
        report.update(status=end["status"], evidence=end["evidence"])
    if not terminal and not egress:
        print(json.dumps({"journal": report}), flush=True)
        raise AssertionError("missing Desktop terminal outcome")
    return report
