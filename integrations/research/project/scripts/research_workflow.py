#!/usr/bin/env python3
"""Project client for Seatd programs. No polling or local run database."""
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
READER_MODULES = (
    "workflow",
    "workflow_facts",
    "workflow_observation",
    "runtime",
    "signals",
    "validator",
    "seatd",
    "door_proxy",
)

OBJECTIVE = {
    "action": "snapshot",
    "timeoutMs": 6 * 60 * 60 * 1000,
    "contract": {
        "scope": "research",
        "limit": 32,
        "proof": "final-receipt.done",
        "effects": {
            "snapshot": {
                "input": {"protocol": "string"},
                "outcomes": {"snapshot.done": {"outcome": "string", "brief": "string"}},
            },
            "framing": {
                "input": {"protocol": "string"},
                "outcomes": {"framing.done": {"approved": "boolean"}},
            },
            "confirm": {
                "input": {"protocol": "string"},
                "outcomes": {"confirm.done": {"valid": "boolean"}},
            },
            "pause": {
                "input": {"protocol": "string"},
                "outcomes": {"pause.done": {"resume": "boolean"}},
            },
            "turn": {
                "input": {"brief": "string"},
                "outcomes": {"turn.done": {"done": "boolean", "channel": "string"}},
            },
            "final-receipt": {
                "input": {"channel": "string"},
                "outcomes": {"final-receipt.done": {"ok": "boolean"}},
            },
        },
    },
}

SAMPLE_CASES = {
    "rejected": {
        "subject": "example",
        "reports": [
            {"application": "s1", "outcome": "snapshot.done", "fields": {"outcome": "framing", "brief": ""}},
            {"application": "f1", "outcome": "framing.done", "fields": {"approved": False}},
        ],
    },
    "stale": {
        "subject": "example",
        "reports": [
            {"application": "s1", "outcome": "snapshot.done", "fields": {"outcome": "framing", "brief": ""}},
            {"application": "f1", "outcome": "framing.done", "fields": {"approved": True}},
            {"application": "c1", "outcome": "confirm.done", "fields": {"valid": False}},
        ],
    },
    "approved": {
        "subject": "example",
        "reports": [
            {"application": "s1", "outcome": "snapshot.done", "fields": {"outcome": "framing", "brief": ""}},
            {"application": "f1", "outcome": "framing.done", "fields": {"approved": True}},
            {"application": "c1", "outcome": "confirm.done", "fields": {"valid": True}},
            {"application": "s2", "outcome": "snapshot.done", "fields": {"outcome": "wake", "brief": "[research loop]"}},
            {"application": "t1", "outcome": "turn.done", "fields": {"done": True, "channel": ""}},
            {"application": "r1", "outcome": "final-receipt.done", "fields": {"ok": True}},
        ],
    },
    "delegated": {
        "subject": "example",
        "reports": [
            {"application": "s1", "outcome": "snapshot.done", "fields": {"outcome": "wake", "brief": "[research loop]"}},
            {"application": "t1", "outcome": "turn.done", "fields": {"done": True, "channel": ""}},
            {"application": "r1", "outcome": "final-receipt.done", "fields": {"ok": True}},
        ],
    },
    "terminal-receipt": {
        "subject": "example",
        "reports": [
            {"application": "s1", "outcome": "snapshot.done", "fields": {"outcome": "wake", "brief": "[research loop]"}},
            {"application": "t1", "outcome": "turn.done", "fields": {"done": True, "channel": "room-1"}},
            {"application": "r1", "outcome": "final-receipt.done", "fields": {"ok": True}},
        ],
    },
    "terminal-failure": {
        "subject": "example",
        "reports": [
            {"application": "s1", "outcome": "snapshot.done", "fields": {"outcome": "wake", "brief": "[research loop]"}},
            {"application": "t1", "outcome": "turn.done", "fields": {"done": True, "channel": "room-1"}},
            {"application": "r1", "outcome": "final-receipt.done", "fields": {"ok": False}},
        ],
    },
    "resume-and-retry": {
        "subject": "example",
        "reports": [
            {"application": "s1", "outcome": "snapshot.done", "fields": {"outcome": "pause", "brief": ""}},
            {"application": "p1", "outcome": "pause.done", "fields": {"resume": True}},
            {"application": "s2", "outcome": "snapshot.done", "fields": {"outcome": "wake", "brief": "first"}},
            {"application": "t1", "outcome": "turn.done", "fields": {"done": False, "channel": "old"}},
            {"application": "s3", "outcome": "snapshot.done", "fields": {"outcome": "wake", "brief": "second"}},
            {"application": "t2", "outcome": "turn.done", "fields": {"done": True, "channel": "current"}},
            {"application": "r1", "outcome": "final-receipt.done", "fields": {"ok": True}},
        ],
    },
    "cancel-pause": {
        "subject": "example",
        "reports": [
            {"application": "s1", "outcome": "snapshot.done", "fields": {"outcome": "pause", "brief": ""}},
            {"application": "p1", "outcome": "pause.done", "fields": {"resume": False}},
        ],
    },
    "refused": {
        "subject": "example",
        "reports": [
            {"application": "s1", "outcome": "snapshot.done", "fields": {"outcome": "refused", "brief": ""}},
        ],
    },
}


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def reader_digest(root: Path) -> str:
    digest_obj = hashlib.sha256()
    for name in READER_MODULES:
        digest_obj.update((root / "scripts" / f"research_{name}.py").read_bytes())
        digest_obj.update(b"\0")
    return digest_obj.hexdigest()


def cli(root: Path, *args: str, protocol: str = ""):
    proc = subprocess.run(
        ["seatd", *([] if args[0] in {"build", "run", "test", "check", "replay"} else ["workflow"]), *args],
        cwd=root,
        capture_output=True,
        env={**os.environ, "RESEARCH_PROTOCOL": protocol},
    )
    if proc.returncode:
        raise ValueError(
            f"seatd {args[0]}: " + proc.stderr.decode(errors="replace").strip()[:1000]
        )
    return json.loads(proc.stdout)


def spec_file(folder: Path) -> Path:
    path = folder / "objective.json"
    if not path.exists():
        path.write_text(json.dumps(OBJECTIVE))
    return path


def verify(root: Path, plan: Path, spec: Path, run_cases: bool = False) -> dict:
    report = cli(root, "check", str(plan), "--objective", str(spec))
    if not report.get("ok"):
        raise ValueError("workflow did not pass check")
    if not run_cases:
        return dict(check=report, simulations=[])
    simulations = []
    with tempfile.TemporaryDirectory(dir=plan.parent) as tmp:
        for name, fixture in SAMPLE_CASES.items():
            fixture_path = Path(tmp) / f"{name}.json"
            fixture_path.write_text(json.dumps(fixture))
            history = cli(root, "test", str(plan), str(fixture_path), "--objective", str(spec))
            trace_path = Path(tmp) / f"{name}-trace.json"
            trace_path.write_text(json.dumps(history))
            replayed = cli(root, "replay", str(plan), str(trace_path), "--objective", str(spec))
            simulations.append(replayed["disposition"])
    return dict(check=report, simulations=simulations)


def digest(plan: Path) -> str:
    return sha(plan.read_bytes().strip())


def pinned(folder: Path, expected: str) -> Path:
    if not re.fullmatch("[a-f0-9]{64}", expected):
        raise ValueError("invalid plan digest")
    path = folder / f"{expected}.json"
    if path.is_symlink() or not path.is_file() or digest(path) != expected:
        raise ValueError("no matching pinned research plan in this checkout")
    return path


def meta_path(folder: Path) -> Path:
    return folder / "meta.json"


def read_meta(folder: Path) -> dict:
    return json.loads(meta_path(folder).read_text())


def write_meta(folder: Path, data: dict) -> None:
    tmp = folder / f".meta.{os.getpid()}.tmp"
    tmp.write_text(json.dumps(data, sort_keys=True))
    os.chmod(tmp, 0o600)
    tmp.replace(meta_path(folder))


def check_reader(root: Path, expected_reader: str) -> None:
    if reader_digest(root) != expected_reader:
        raise ValueError("checkout reader differs from the pinned reader; restore it before migrating")


def build(root: Path, folder: Path, protocol: str, run_cases: bool = False) -> tuple[Path, dict]:
    spec = spec_file(folder)
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        path = Path(tmp) / "plan.json"
        cli(root, "build", SOURCE, "--objective", str(spec), "-o", str(path), protocol=protocol)
        report = verify(root, path, spec, run_cases=run_cases)
        final = folder / f"{digest(path)}.json"
        if not final.exists():
            os.link(path, final)
        return pinned(folder, digest(path)), report


def summary(run_id: str, shown: dict, meta: dict | None = None, history: bool = False) -> dict:
    cut = shown.get("cut", {})
    phase = cut.get("phase", "")
    disposition = cut.get("disposition")
    status = "end" if disposition == "success" else "abort" if phase == "closed" else "running"
    pending = cut.get("request")
    entries = shown.get("history", {}).get("entries", [])
    result = {
        "id": run_id,
        "status": status,
        "phase": phase,
        "disposition": disposition,
        "digest": (meta or {}).get("digest", ""),
        "pending": pending.get("action") if isinstance(pending, dict) else None,
        "request": pending,
        "values": cut.get("values", {}),
        "receipts": [
            e["input"]["receipt"]
            for e in entries
            if isinstance(e, dict) and e.get("input", {}).get("kind") == "receipt"
        ][-20:],
    }
    if history:
        result["entries"] = entries[-40:]
    return result


def answer_request(root: Path, folder: Path, run_id: str, request: dict, outcome: str, fields: dict) -> dict:
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        receipt_path = Path(tmp) / "receipt.json"
        receipt = {
            "request": request,
            "application": sha(json.dumps([run_id, request["operation"], outcome, fields], sort_keys=True).encode()),
            "outcome": outcome,
            "fields": fields,
        }
        receipt_path.write_text(json.dumps(receipt))
        cli(root, "answer", run_id, str(receipt_path))
    return cli(root, "show", run_id)


def evaluate_policy(root: Path, facts: dict, memory: dict) -> dict:
    proc = subprocess.run(
        [
            "bun",
            "-e",
            "import { choose } from './.seatd/workflows/research-policy.ts'; "
            "const { facts, memory } = JSON.parse(await Bun.stdin.text()); "
            "await Bun.write(Bun.stdout, JSON.stringify(choose(facts, memory)));",
        ],
        cwd=root,
        input=json.dumps({"facts": facts, "memory": memory}).encode(),
        capture_output=True,
    )
    if proc.returncode != 0:
        raise ValueError("research policy failed: " + proc.stderr.decode(errors="replace").strip()[:400])
    return json.loads(proc.stdout)


def advance_host_steps(root: Path, folder: Path, run_id: str, shown: dict, meta: dict) -> dict:
    protocol = meta["protocol"]
    while True:
        cut = shown.get("cut", {})
        if cut.get("phase") != "sent":
            return shown
        request = cut.get("request") or {}
        action = request.get("action")
        if action == "snapshot":
            snap = snapshot(root, protocol, meta.get("last_turn", {}), meta.get("prior_confirm", {}))
            if snap.get("pending"):
                return shown
            meta["binding"] = snap["binding"]
            decision = evaluate_policy(root, snap["facts"], meta.get("memory", {}))
            meta["memory"] = decision["output"].get("memory", {})
            meta["last_policy"] = decision["output"]
            write_meta(folder, meta)
            shown = answer_request(
                root,
                folder,
                run_id,
                request,
                "snapshot.done",
                {"outcome": decision["outcome"], "brief": decision["output"].get("brief", "")},
            )
            continue
        if action == "confirm":
            exp, binding, approval = framing(root, protocol, {})
            valid = bool(approval) and approval == meta.get("approval_sha256", "") and binding == meta.get("binding")
            meta["prior_confirm"] = {"valid": valid, "approval": approval if valid else ""}
            write_meta(folder, meta)
            shown = answer_request(root, folder, run_id, request, "confirm.done", {"valid": valid})
            continue
        return shown


def resolve(root: Path, run: dict, action: str, protocol: str, folder: Path | None = None, meta: dict | None = None) -> dict:
    cut = run.get("cut", {})
    request = cut.get("request")
    if cut.get("phase") != "sent" or not isinstance(request, dict):
        raise ValueError("expected one open program request")
    pending = request.get("action")
    if action == "resume":
        if pending != "pause":
            raise ValueError("only a paused research decision can resume")
        if folder is not None:
            return answer_request(root, folder, run["id"], request, "pause.done", {"resume": True})
        return cli(root, "answer", run["id"], json.dumps({"resume": True}))
    if pending != "framing":
        raise ValueError("no open framing approval")
    exp, binding, approval = framing(root, protocol, {})
    expected_binding = (meta or {}).get("binding")
    if expected_binding is not None and expected_binding != binding:
        raise ValueError("framing changed since the gate opened")
    if not approval and exp["approval"] != "refused":
        raise ValueError("missing, uncommitted or stale framing approval")
    if meta is not None and folder is not None:
        meta["approval_sha256"] = approval
        write_meta(folder, meta)
        return answer_request(root, folder, run["id"], request, "framing.done", {"approved": bool(approval)})
    return cli(root, "answer", run["id"], json.dumps({"approved": bool(approval), "approval_sha256": approval}))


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
            plan, report = build(root, Path(tmp), protocol, run_cases=(action == "test"))
            return dict(digest=digest(plan), **report)
    if action == "status" and not args.get("run_id"):
        return {"runs": [r for r in cli(root, "list") if isinstance(r, str) and r.startswith(owner)]}

    label = args.get("run_id", "")
    if not re.fullmatch("[a-z0-9][a-z0-9-]{0,39}", label):
        raise ValueError("run_id must be a short lowercase label")
    run_id = owner + label
    folder = db.parent / "workflows" / run_id
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (folder.parent / "client.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if action == "start":
            legacy(db)
            existing_ids = cli(root, "list")
            for other_id in existing_ids:
                if not isinstance(other_id, str) or not other_id.startswith(prefix):
                    continue
                if other_id == run_id:
                    meta = read_meta(folder)
                    if meta["protocol"] != protocol:
                        raise ValueError("run_id already bound to another protocol")
                    return summary(run_id, cli(root, "show", run_id), meta)
                shown = cli(root, "show", other_id)
                if shown.get("cut", {}).get("phase") != "closed":
                    raise ValueError("research workflow already running in this checkout")
            _, binding, _ = framing(root, protocol, {})
            plan, _ = build(root, folder, protocol)
            spec = spec_file(folder)
            plan_digest = digest(plan)
            meta = {
                "protocol": protocol,
                "digest": plan_digest,
                "history": [plan_digest],
                "reader": reader_digest(root),
                "binding": binding,
                "memory": {},
                "last_turn": {},
                "prior_confirm": {},
            }
            write_meta(folder, meta)
            cli(root, "run", str(plan), protocol, "--objective", str(spec), "--id", run_id)
            shown = advance_host_steps(root, folder, run_id, cli(root, "show", run_id), meta)
            return summary(run_id, shown, meta)

        meta = read_meta(folder)
        shown = cli(root, "show", run_id)
        if action in ("show", "status", "history"):
            return summary(run_id, shown, meta, action == "history")
        if action == "stop":
            cli(root, "cancel", run_id)
            return summary(run_id, cli(root, "show", run_id), meta)
        protocol = meta["protocol"]
        if action in ("sync_approval", "resume"):
            shown = resolve(root, {"id": run_id, **shown}, action, protocol, folder, meta)
            shown = advance_host_steps(root, folder, run_id, shown, meta)
            return summary(run_id, shown, meta)
        if action == "replay":
            name = args.get("case")
            if name not in SAMPLE_CASES:
                raise ValueError("choose an embedded research test case")
            current = pinned(folder, meta["digest"])
            spec = spec_file(folder)
            with tempfile.TemporaryDirectory(dir=folder) as tmp:
                fixture_path = Path(tmp) / f"{name}.json"
                fixture_path.write_text(json.dumps(SAMPLE_CASES[name]))
                trace = cli(root, "test", str(current), str(fixture_path), "--objective", str(spec))
                trace_path = Path(tmp) / "trace.json"
                trace_path.write_text(json.dumps(trace))
                return cli(root, "replay", str(current), str(trace_path), "--objective", str(spec))
        check_reader(root, meta["reader"])
        if action == "rollback":
            if len(meta.get("history", [])) < 2:
                raise ValueError("no migration to roll back")
            prev = meta["history"][-2]
            candidate = pinned(folder, prev)
            verify(root, candidate, spec_file(folder))
            meta["history"].pop()
            meta["digest"] = prev
            write_meta(folder, meta)
            return summary(run_id, shown, meta)
        candidate, _ = build(root, folder, protocol)
        new_digest = digest(candidate)
        if new_digest != meta["digest"]:
            meta["digest"] = new_digest
            meta.setdefault("history", []).append(new_digest)
            write_meta(folder, meta)
        return summary(run_id, shown, meta)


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
