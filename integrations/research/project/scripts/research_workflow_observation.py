"""Read-only legacy comparison; can run directly from the uninstalled package."""
from __future__ import annotations

import argparse
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import subprocess


def legacy(db: Path, *, observe: bool = False, generation: int | None = None) -> list[dict]:
    """One consistent, read-only view. Never open OpsStore or acknowledge a legacy message."""
    if not db.exists():
        return []
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute("BEGIN")
        if not conn.execute("SELECT 1 FROM sqlite_master WHERE name='loop_state'").fetchone():
            return []
        current = conn.execute("SELECT generation, state FROM loop_state WHERE id=1").fetchone()
        if not observe:
            if current and current["state"] != "stopped":
                raise ValueError("stop the legacy loop before cutover; its state was left untouched")
            if conn.execute("SELECT 1 FROM loop_outbox WHERE state IN ('pending','withdrawing')").fetchone():
                raise ValueError("legacy delivery still outstanding; reconcile it before cutover")
            return []
        if generation is None and current:
            generation = current["generation"]
        events = conn.execute("""
            SELECT seq, at, kind, workflow_sha, facts, actions, detail FROM loop_events
            WHERE generation=? AND kind IN ('decision','tick','pause','wake','running','wake-not-entered')
            ORDER BY seq
        """, (generation,))
        records = []
        for row in events:
            entry = dict(row)
            for field in ("facts", "actions", "detail"):
                entry[field] = json.loads(entry[field]) if entry[field] else None
            if row["kind"] == "wake":
                mid = entry["detail"]["message_id"]
                sent = conn.execute("""
                    SELECT state, channels, wait_ids, memory, workflow_sha FROM loop_outbox
                    WHERE generation=? AND message_id=?
                """, (generation, mid)).fetchone()
                if sent:
                    # The event and both acknowledgments commit with exactly
                    # the same timestamp in the legacy transaction.
                    key = (generation, row["at"])
                    channels = conn.execute("SELECT channel FROM loop_receipts_seen WHERE generation=? AND at=?", key)
                    waits = conn.execute("SELECT wait_id FROM loop_waits WHERE generation=? AND notified_at=?", key)
                    entry["acknowledged"] = dict(channels=[r[0] for r in channels], wait_ids=[r[0] for r in waits])
                    entry["outbox"] = dict(sent)
                    for key in ("channels", "wait_ids", "memory"):
                        entry["outbox"][key] = json.loads(sent[key])
            records.append(entry)
        return records


def compare(db: Path, generation: int | None = None) -> dict:
    project = Path(__file__).resolve().parents[1]
    rows = legacy(db.resolve(), observe=True, generation=generation)
    proc = subprocess.run(["bun", "--no-install", ".seatd/workflows/observe.ts"], cwd=project,
                          input=json.dumps(rows).encode(), capture_output=True)
    if proc.returncode:
        raise ValueError("could not compare legacy decisions and receipts")
    return json.loads(proc.stdout)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("db", type=Path, help="legacy checkout's private state.sqlite")
    parser.add_argument("--generation", type=int, help="default: current generation")
    args = parser.parse_args()
    result = compare(args.db, args.generation)
    print(json.dumps(result))
    raise SystemExit(0 if result["matched"] else 1)
