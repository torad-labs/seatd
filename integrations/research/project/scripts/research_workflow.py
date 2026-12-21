#!/usr/bin/env python3
"""Project client for seatd workflow. No polling, dispatch, or local run database."""
from __future__ import annotations

import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import research_runtime as rt
import research_validator as rv
from research_workflow_facts import experiment_id, framing, snapshot
from research_workflow_observation import compare, legacy

SOURCE = ".seatd/workflows/research.ts"
LOOP = {"start", "status", "history", "sync_approval", "resume", "stop", "observe"}
WORKFLOW = {"show", "check", "test", "replay", "apply", "rollback"}
MUTATIONS = {"start", "sync_approval", "resume", "stop", "apply", "rollback"}


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def cli(root: Path, *args: str, protocol: str = ""):
    proc = subprocess.run(["seatd", "workflow", *args], cwd=root, capture_output=True,
                          env={**os.environ, "RESEARCH_PROTOCOL": protocol})
    if proc.returncode:
        raise ValueError(f"seatd workflow {args[0]}: " + proc.stderr.decode(errors="replace").strip()[:1000])
    return json.loads(proc.stdout)


def verify(root: Path, plan: Path) -> dict:
    report = cli(root, "check", str(plan))
    tests = cli(root, "test", str(plan))
    if not report.get("ok") or not tests:
        raise ValueError("workflow did not pass check and simulation")
    return dict(check=report, simulations=[test["status"] for test in tests])


def digest(plan: Path) -> str:
    return sha(plan.read_bytes().strip())


def pinned(folder: Path, expected: str) -> Path:
    if not re.fullmatch("[a-f0-9]{64}", expected):
        raise ValueError("invalid plan digest")
    path = folder / f"{expected}.json"
    if path.is_symlink() or not path.is_file() or digest(path) != expected:
        raise ValueError("no matching pinned research plan in this checkout")
    return path


def settings_of(plan: Path) -> dict:
    return json.loads(plan.read_bytes())["nodes"]["snapshot"]["reads"][0]["fallback"]


def check_migration(root: Path, run: dict, current: Path, candidate: Path) -> None:
    # Snapshot reads its own last accepted settings before considering the new
    # fallback. Neither a new plan nor a rollback rewrites that accepted fact.
    settings = settings_of(current)
    if settings_of(candidate) != settings or any(
        item["output"]["settings"] != settings for item in run["accepted"] if item["node"] == "snapshot"
    ):
        raise ValueError("migration would change pinned reader settings; start a new run")
    # Rollback loads cached bytes without rebuilding. Check the actual modules
    # against the pinned digest before sending either migration to seatd.
    modules = settings.get("readerModules")
    if not modules or not all(re.fullmatch("[a-z_]+", name) for name in modules):
        raise ValueError("plan lacks a valid pinned reader manifest")
    reader = hashlib.sha256()
    for name in modules:
        reader.update((root / "scripts" / f"research_{name}.py").read_bytes())
        reader.update(b"\0")
    if reader.hexdigest() != settings["reader"]:
        raise ValueError("checkout reader differs from the pinned reader; restore it before migrating")


def build(root: Path, folder: Path, protocol: str) -> tuple[Path, dict]:
    # Hash and retain precisely the checked bytes; never put a plan in the checkout.
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        path = Path(tmp) / "plan.json"
        cli(root, "build", SOURCE, "-o", str(path), protocol=protocol)
        if settings_of(path)["protocol"] != protocol:
            raise ValueError("build did not pin the requested protocol")
        report = verify(root, path)
        final = folder / f"{digest(path)}.json"
        if not final.exists():
            os.link(path, final)
        return pinned(folder, digest(path)), report


def summary(run: dict, history: bool = False) -> dict:
    result = {key: run.get(key) for key in ("id", "status", "digest", "reason", "migrations")}
    result["cases"] = [c for c in run["cases"] if not c.get("answer") and not c.get("isWithdrawn")]
    result["effects"] = run["effects"][-20:]
    if history:
        result["accepted"] = run["accepted"][-20:]
    return result


def resolve(root: Path, run: dict, action: str, protocol: str) -> dict:
    # Never accept an arbitrary answer, case id, approval flag or role from MCP.
    open_cases = [c for c in run["cases"] if not c.get("answer") and not c.get("isWithdrawn")]
    if len(open_cases) != 1:
        raise ValueError("expected one open case")
    case = open_cases[0]
    if action == "resume":
        if case["reason"] != "decision" or case["outcomes"] != ["continue", "abort"]:
            raise ValueError("only a paused research decision can resume")
        answer = {"outcome": "continue", "output": {}}
    else:
        if case.get("role") != "research-lead" or case["reason"] != "approval":
            raise ValueError("no open framing approval")
        exp, binding, approval = framing(root, protocol, {})
        if case["inputs"] != [binding]:
            raise ValueError("framing changed since the gate opened")
        if not approval and exp["approval"] != "refused":
            raise ValueError("missing, uncommitted or stale framing approval")
        answer = {"approved": bool(approval), "approval_sha256": approval}
    return cli(root, "resolve", run["id"], case["id"], json.dumps(answer))


def client(root: Path, tool: str, args: dict) -> dict:
    action = args.get("action")
    if tool not in ("loop", "loop_workflow") or action not in (LOOP if tool == "loop" else WORKFLOW):
        raise ValueError("unknown research workflow action")
    session = args.get("session")
    if not isinstance(session, str) or not session:
        raise ValueError("trusted calling session required")
    host, error = rt.ensure_host_seatd_context()
    if not host:
        raise ValueError(error)
    protocol = args.get("protocol_path", "")
    if action == "start":
        experiment_id(protocol)
    if action in MUTATIONS and args.get("execute") is not True:
        return {"executed": False, "action": action, "run_id": args.get("run_id"), "protocol_path": protocol}
    if action == "observe":
        return compare(rt.state_db_path(root), args.get("generation"))

    db = rt.default_state_db(root)
    prefix = "research-" + db.parent.name + "-"
    owner = prefix + sha(session.encode())[:16] + "-"
    if action in ("check", "test"):
        with tempfile.TemporaryDirectory() as tmp:
            plan, report = build(root, Path(tmp), protocol)
            return dict(digest=digest(plan), **report)
    if action == "status" and not args.get("run_id"):
        return {"runs": [r for r in cli(root, "list") if r["id"].startswith(owner)]}

    label = args.get("run_id", "")
    if not re.fullmatch("[a-z0-9][a-z0-9-]{0,39}", label):
        raise ValueError("run_id must be a short lowercase label")
    run_id = owner + label
    folder = db.parent / "workflows" / run_id
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    # Serialize competing MCP submissions, not the run. Seatd owns the durable
    # idempotency key and all subsequent progress, approvals and cancellation.
    with (folder.parent / "client.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if action == "start":
            legacy(db)
            for row in cli(root, "list"):
                if not row["id"].startswith(prefix):
                    continue
                if row["id"] == run_id:
                    if settings_of(pinned(folder, row["digest"]))["protocol"] != protocol:
                        raise ValueError("run_id already bound to another protocol")
                    return summary(cli(root, "show", run_id))
                if row["status"] == "running":
                    raise ValueError("research workflow already running in this checkout")
                # A terminal graph may still be retiring a managed seat.
                previous = cli(root, "show", row["id"])
                if any(e.get("cleanup") == "required" for e in previous["effects"]):
                    raise ValueError("previous research session still retiring")
            framing(root, protocol, {})
            plan, _ = build(root, folder, protocol)
            return summary(cli(root, "run", str(plan), "--id", run_id))

        run = cli(root, "show", run_id)
        if action in ("show", "status", "history"):
            return summary(run, action == "history")
        if action == "stop":
            return summary(cli(root, "cancel", run_id))
        current = pinned(folder, run["digest"])
        protocol = settings_of(current)["protocol"]
        if action in ("sync_approval", "resume"):
            return summary(resolve(root, run, action, protocol))
        if action == "rollback":
            if not run["migrations"]:
                raise ValueError("no migration to roll back")
            candidate = pinned(folder, run["migrations"][-1]["from"])
            verify(root, candidate)
        else:
            candidate, _ = build(root, folder, protocol)
        if action == "replay":
            name = args.get("case")
            if name not in [item["name"] for item in json.loads(current.read_bytes())["cases"]]:
                raise ValueError("choose an embedded research test case")
            return cli(root, "replay", str(current), name, str(candidate))
        check_migration(root, run, current, candidate)
        if digest(candidate) == run["digest"]:
            return summary(run)
        migrated = cli(root, "migrate", run_id, str(candidate), "--from", run["digest"])
        if migrated["digest"] != digest(candidate) or migrated["migrations"][-1]["from"] != run["digest"]:
            raise ValueError("concurrent migration detected; inspect status before taking another action")
        return summary(migrated)


def main() -> int:
    try:
        root = rv.resolve_root(require_env=True)
        args = json.load(sys.stdin)
        tool = sys.argv[1]
        if tool == "snapshot":
            result = snapshot(root, **args)
        else:
            result = client(root, tool, args)
        print(json.dumps({"schema_version": 1, "ok": True, **result}, ensure_ascii=False))
        return 0
    except (ValueError, KeyError, TypeError, sqlite3.Error, OSError) as exc:
        print(json.dumps({"error": str(exc)}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
