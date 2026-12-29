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
REPLACES = (
    "seatd can't change the plan of a run that has started, so this cancels the run and starts a "
    "replacement with the other plan under a new id. The framing approval, stall count and last "
    "handoff carry over. An open request, such as a turn in progress, is withdrawn: its answer will be "
    "refused and the replacement asks again."
)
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
                "outcomes": {
                    "turn.done": {
                        "done": "boolean",
                        "channel": "string",
                        "next_step": "string",
                        "evidence": "string",
                    },
                },
            },
            "final-receipt": {
                "input": {"channel": "string"},
                "outcomes": {"final-receipt.done": {"ok": "boolean"}},
            },
        },
    },
}

NO_HANDOFF = {"next_step": "", "evidence": ""}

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
            {"application": "t1", "outcome": "turn.done", "fields": {"done": True, "channel": "", **NO_HANDOFF}},
            {"application": "r1", "outcome": "final-receipt.done", "fields": {"ok": True}},
        ],
    },
    "delegated": {
        "subject": "example",
        "reports": [
            {"application": "s1", "outcome": "snapshot.done", "fields": {"outcome": "wake", "brief": "[research loop]"}},
            {"application": "t1", "outcome": "turn.done", "fields": {"done": True, "channel": "", **NO_HANDOFF}},
            {"application": "r1", "outcome": "final-receipt.done", "fields": {"ok": True}},
        ],
    },
    "terminal-receipt": {
        "subject": "example",
        "reports": [
            {"application": "s1", "outcome": "snapshot.done", "fields": {"outcome": "wake", "brief": "[research loop]"}},
            {"application": "t1", "outcome": "turn.done", "fields": {"done": True, "channel": "room-1", **NO_HANDOFF}},
            {"application": "r1", "outcome": "final-receipt.done", "fields": {"ok": True}},
        ],
    },
    "terminal-failure": {
        "subject": "example",
        "reports": [
            {"application": "s1", "outcome": "snapshot.done", "fields": {"outcome": "wake", "brief": "[research loop]"}},
            {"application": "t1", "outcome": "turn.done", "fields": {"done": True, "channel": "room-1", **NO_HANDOFF}},
            {"application": "r1", "outcome": "final-receipt.done", "fields": {"ok": False}},
        ],
    },
    "resume-and-retry": {
        "subject": "example",
        "reports": [
            {"application": "s1", "outcome": "snapshot.done", "fields": {"outcome": "pause", "brief": ""}},
            {"application": "p1", "outcome": "pause.done", "fields": {"resume": True}},
            {"application": "s2", "outcome": "snapshot.done", "fields": {"outcome": "wake", "brief": "first"}},
            {"application": "t1", "outcome": "turn.done", "fields": {"done": False, "channel": "old", **NO_HANDOFF}},
            {"application": "s3", "outcome": "snapshot.done", "fields": {"outcome": "wake", "brief": "second"}},
            {"application": "t2", "outcome": "turn.done", "fields": {"done": True, "channel": "current", **NO_HANDOFF}},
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


def cli(root: Path, *args: str):
    proc = subprocess.run(
        ["seatd", *([] if args[0] in {"build", "run", "test", "check", "replay"} else ["workflow"]), *args],
        cwd=root,
        capture_output=True,
    )
    if proc.returncode:
        raise ValueError(
            f"seatd {args[0]}: " + proc.stderr.decode(errors="replace").strip()[:1000]
        )
    return json.loads(proc.stdout)


def spec_file(folder: Path, plan_digest: str) -> Path:
    """The objective a plan was built with. Plans built before each kept its own share one."""
    path = folder / f"{plan_digest}.objective.json"
    return path if path.exists() else folder / "objective.json"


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
    """The run's record. One written before a run could be replaced is its folder's first and only run."""
    return {"run": folder.name, "attempt": 1, "replaces": "", **json.loads(meta_path(folder).read_text())}


def write_meta(folder: Path, data: dict) -> None:
    tmp = folder / f".meta.{os.getpid()}.tmp"
    tmp.write_text(json.dumps(data, sort_keys=True))
    os.chmod(tmp, 0o600)
    tmp.replace(meta_path(folder))


def check_reader(root: Path, expected_reader: str) -> None:
    if reader_digest(root) != expected_reader:
        raise ValueError("checkout reader differs from the pinned reader; restore it before changing this run's plan")


def build(root: Path, folder: Path, run_cases: bool = False) -> tuple[Path, dict]:
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        spec = Path(tmp) / "objective.json"
        spec.write_text(json.dumps(OBJECTIVE))
        path = Path(tmp) / "plan.json"
        cli(root, "build", SOURCE, "--objective", str(spec), "-o", str(path))
        report = verify(root, path, spec, run_cases=run_cases)
        objective = folder / f"{digest(path)}.objective.json"
        if not objective.exists():
            os.link(spec, objective)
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
        "plans": (meta or {}).get("history", []),
        "pending": pending.get("action") if isinstance(pending, dict) else None,
        "waiting_for": shown.get("waiting_for"),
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


def last_turn(shown: dict, meta: dict) -> dict:
    """The run's latest answered turn, or the one its replaced run ended with."""
    for entry in reversed(shown["history"]["entries"]):
        receipt = entry["input"].get("receipt")
        if receipt and receipt["outcome"] == "turn.done":
            return receipt["fields"]
    return meta["last_turn"]


def advance_host_steps(root: Path, folder: Path, run_id: str, shown: dict, meta: dict) -> dict:
    protocol = meta["protocol"]
    while True:
        cut = shown.get("cut", {})
        if cut.get("phase") != "sent":
            return shown
        request = cut.get("request") or {}
        action = request.get("action")
        if action == "snapshot":
            snap = snapshot(root, protocol, last_turn(shown, meta), meta.get("prior_confirm", {}))
            if snap.get("pending"):
                return {**shown, "waiting_for": snap["pending"]["path"]}
            meta["binding"] = snap["binding"]
            write_meta(folder, meta)
            decision = evaluate_policy(root, snap["facts"], meta.get("memory", {}))
            shown = answer_request(
                root,
                folder,
                run_id,
                request,
                "snapshot.done",
                {"outcome": decision["outcome"], "brief": decision["output"].get("brief", "")},
            )
            # Only an accepted snapshot counts as a wake; a retry of a lost one must not add a stall.
            meta["memory"] = decision["output"].get("memory", {})
            meta["last_policy"] = decision["output"]
            write_meta(folder, meta)
            continue
        if action == "confirm":
            exp, binding, approval = framing(root, protocol, {})
            valid = bool(approval) and approval == meta.get("approval_sha256", "") and binding == meta.get("binding")
            meta["prior_confirm"] = {"valid": valid, "approval": approval if valid else ""}
            write_meta(folder, meta)
            shown = answer_request(root, folder, run_id, request, "confirm.done", {"valid": valid})
            continue
        if action == "final-receipt":
            # The last turn's supervisor, when it left one, must have succeeded under the framing the turn worked from.
            final = snapshot(root, protocol, last_turn(shown, meta), meta.get("prior_confirm", {}))
            if final.get("pending"):
                return {**shown, "waiting_for": final["pending"]["path"]}
            facts = final["facts"]
            ok = (
                all(receipt["ok"] for receipt in facts["receipts_since_wake"])
                and not facts["experiment"]["human_decision_pending"]
                and final["binding"] == meta["binding"]
            )
            shown = answer_request(root, folder, run_id, request, "final-receipt.done", {"ok": ok})
            continue
        return shown


def resolve(root: Path, run: dict, action: str, protocol: str, folder: Path, meta: dict) -> dict:
    cut = run.get("cut", {})
    request = cut.get("request")
    if cut.get("phase") != "sent" or not isinstance(request, dict):
        raise ValueError("expected one open program request")
    pending = request.get("action")
    if action == "resume":
        if pending in ("snapshot", "confirm", "final-receipt"):
            return run
        if pending != "pause":
            raise ValueError(
                f"only a paused research decision, a waiting snapshot or a final receipt can resume; "
                f"this run waits for {pending}"
            )
        return answer_request(root, folder, run["id"], request, "pause.done", {"resume": True})
    if pending != "framing":
        raise ValueError("no open framing approval")
    exp, binding, approval = framing(root, protocol, {})
    if meta["binding"] != binding:
        raise ValueError("framing changed since the gate opened")
    if not approval and exp["approval"] != "refused":
        raise ValueError("missing, uncommitted or stale framing approval")
    meta["approval_sha256"] = approval
    write_meta(folder, meta)
    return answer_request(root, folder, run["id"], request, "framing.done", {"approved": bool(approval)})


def make_room(root: Path, prefix: str, runs: list, replaces: str) -> None:
    """One research run per checkout: cancel the run being replaced and refuse beside any other."""
    for other in runs:
        if other.startswith(prefix) and cli(root, "show", other).get("cut", {}).get("phase") != "closed":
            if other != replaces:
                raise ValueError("research workflow already running in this checkout")
            cli(root, "cancel", other)


def launch(root: Path, folder: Path, meta: dict, runs: list) -> dict:
    """Admit the recorded run unless seatd already has it, then take every step this client answers."""
    if meta["run"] not in runs:
        plan, spec = pinned(folder, meta["digest"]), spec_file(folder, meta["digest"])
        cli(root, "run", str(plan), meta["protocol"], "--objective", str(spec), "--id", meta["run"])
    return advance_host_steps(root, folder, meta["run"], cli(root, "show", meta["run"]), meta)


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
        preview = {"executed": False, "action": action, "run_id": args.get("run_id"), "protocol_path": protocol}
        return {**preview, "effect": REPLACES} if action in ("apply", "rollback") else preview
    if action == "observe":
        return compare(rt.state_db_path(root), args.get("generation"))

    db = rt.default_state_db(root)
    prefix = "research-" + db.parent.name + "-"
    owner = prefix + sha(session.encode())[:16] + "-"
    if action in ("check", "test"):
        with tempfile.TemporaryDirectory() as tmp:
            plan, report = build(root, Path(tmp), run_cases=(action == "test"))
            return dict(digest=digest(plan), **report)
    if action == "status" and not args.get("run_id"):
        return {"runs": [r for r in cli(root, "list") if isinstance(r, str) and r.startswith(owner)]}

    label = args.get("run_id", "")
    if not re.fullmatch("[a-z0-9][a-z0-9-]{0,39}", label):
        raise ValueError("run_id must be a short lowercase label")
    folder = db.parent / "workflows" / (owner + label)
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (folder.parent / "client.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if action == "start":
            legacy(db)
            meta = read_meta(folder) if meta_path(folder).exists() else None
            if meta and meta["protocol"] != protocol:
                raise ValueError("run_id already bound to another protocol")
            runs = cli(root, "list")
            if not meta or meta["run"] not in runs:
                make_room(root, prefix, runs, meta["replaces"] if meta else "")
            if not meta:
                _, binding, _ = framing(root, protocol, {})
                plan, _ = build(root, folder)
                plan_digest = digest(plan)
                meta = {
                    "run": owner + label,
                    "attempt": 1,
                    "replaces": "",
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
            return summary(meta["run"], launch(root, folder, meta, runs), meta)

        meta = read_meta(folder)
        run_id = meta["run"]
        runs = cli(root, "list")
        if run_id not in runs:
            raise ValueError(
                "this run's start was cut short; loop start with the same run_id and protocol_path finishes it"
            )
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
            spec = spec_file(folder, meta["digest"])
            with tempfile.TemporaryDirectory(dir=folder) as tmp:
                fixture_path = Path(tmp) / f"{name}.json"
                fixture_path.write_text(json.dumps(SAMPLE_CASES[name]))
                trace = cli(root, "test", str(current), str(fixture_path), "--objective", str(spec))
                trace_path = Path(tmp) / "trace.json"
                trace_path.write_text(json.dumps(trace))
                return cli(root, "replay", str(current), str(trace_path), "--objective", str(spec))
        check_reader(root, meta["reader"])
        if shown.get("cut", {}).get("phase") == "closed":
            raise ValueError("this run has ended; loop start with a new run_id runs the current source")
        if action == "rollback":
            if len(meta["history"]) < 2:
                raise ValueError("no earlier plan to roll back to")
            history = meta["history"][:-1]
            verify(root, pinned(folder, history[-1]), spec_file(folder, history[-1]))
        else:
            candidate, _ = build(root, folder)
            if digest(candidate) == meta["digest"]:
                note = "The source builds the plan this run already has. Nothing changed."
                return {**summary(run_id, shown, meta), "replaced": None, "note": note}
            history = [*meta["history"], digest(candidate)]
        attempt = meta["attempt"] + 1
        meta.update(
            run=f"{owner}{label}.{attempt}",
            attempt=attempt,
            replaces=run_id,
            digest=history[-1],
            history=history,
            last_turn=last_turn(shown, meta),
        )
        write_meta(folder, meta)
        make_room(root, prefix, runs, run_id)
        shown = launch(root, folder, meta, runs)
        return {**summary(meta["run"], shown, meta), "replaced": run_id, "note": REPLACES}


def main() -> int:
    try:
        root = rv.resolve_root(require_env=True)
        args = json.load(sys.stdin)
        tool = sys.argv[1]
        result = client(root, tool, args)
        print(json.dumps({"schema_version": 1, "ok": True, **result}, ensure_ascii=False))
        return 0
    except (ValueError, KeyError, TypeError, sqlite3.Error, OSError) as exc:
        print(json.dumps({"error": str(exc)}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
