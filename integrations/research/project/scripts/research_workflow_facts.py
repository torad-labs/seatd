"""Read-only research inputs for the seatd plan. No process or workflow ownership here."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re
from research_workflow_observation import legacy

import research_runtime as rt
import research_signals as signals
import research_validator as rv

PROTOCOL = re.compile(r"models/([a-z0-9-]+)/experiments/([0-9]{3}-[a-z0-9-]+)/PROTOCOL\.md")


def experiment_id(protocol: str) -> str:
    match = PROTOCOL.fullmatch(protocol)
    if not match:
        raise ValueError("expected models/<model>/experiments/NNN-<slug>/PROTOCOL.md")
    return "/".join(match.groups())


def _refused(root: Path, protocol: str, experiment: str, topic: str) -> bool:
    # Changing the topic locally or deleting a committed refusal cannot hide it.
    topics = {topic}
    rc, previous, _ = rv._git(root, "show", f"HEAD:{protocol}")
    if rc == 0:
        spec, _ = rv.extract_lock_predicates_from_sec6(
            rv.parse_section_map_raw(previous).get(rv.REQUIRED_PROTOCOL_HEADINGS[5], ""))
        old = (spec or {}).get("topic")
        if isinstance(old, str) and re.fullmatch(r"[a-z0-9][a-z0-9-]*", old):
            topics.add(old)
    for name in topics:
        rel = f"research/reports/{name}/approval.json"
        rc, saved, _ = rv._git(root, "show", f"HEAD:{rel}")
        records = [saved] if rc == 0 else []
        if (root / rel).exists():
            records.append(rv.read_text_rel(root, rel))
        for raw in records:
            data = rv.load_json_strict(raw, rel)
            if not isinstance(data, dict):
                raise ValueError("malformed framing record")
            if data.get("experiment_id") in (None, experiment) and data.get("approved") is False:
                return True
    return False


def framing(root: Path, protocol: str, prior: dict) -> tuple[dict, dict, str]:
    experiment = experiment_id(protocol)
    ready = rt.compute_readiness(root, protocol)
    topic = ready["topic"]
    if ready["experiment_id"] != experiment or not topic:
        raise ValueError("protocol path, experiment and registered topic must agree")
    binding = dict(protocol_path=protocol, experiment_id=experiment, topic=topic,
                   protocol_sha256=ready["protocol_sha256"])
    refused = ready["approval"] == "refused" or _refused(root, protocol, experiment, topic)
    approval = "" if refused else ready["approval_sha256"]
    # New receipt required on a new framing or a new approval. The managed worker
    # cannot supply either the approval hash or the previously confirmed receipt.
    due = (ready["states"]["READY_FOR_REVIEW"] and ready["approval"] != "not_required"
           and not (approval and prior.get("valid") is True and prior.get("approval") == approval))
    gate = next((name for name, passed in ready["states"].items() if not passed), None)
    facts = dict(id=experiment, protocol_path=protocol, next_gate=gate,
                 missing=[m[:300] for m in ready["missing"].get(gate, [])[:5]],
                 approval="refused" if refused else ready["approval"], human_decision_pending=refused or due)
    return facts, binding, approval


def _progress(root: Path, experiment: dict, receipts: list) -> str:
    digest = hashlib.sha256(json.dumps([experiment, receipts], sort_keys=True).encode())
    for args in (("rev-parse", "HEAD"), ("diff", "--no-ext-diff", "HEAD"),
                 ("ls-files", "--others", "--exclude-standard", "-z")):
        rc, body, _ = rv._git(root, *args)
        if rc:
            raise ValueError("cannot fingerprint research checkout")
        digest.update(body.encode())
        if args[0] == "ls-files":
            for rel in filter(None, body.split("\0")):
                stat = (root / rel).lstat()
                digest.update(f"{stat.st_size}:{stat.st_mtime_ns}".encode())
    return digest.hexdigest()


def snapshot(root: Path, protocol: str, turn: dict, prior: dict) -> dict:
    """One accepted turn supplies its handoff, including any outstanding supervisor."""
    legacy(rt.state_db_path(root))  # Also fence a legacy restart between turns.
    exp, binding, approval = framing(root, protocol, prior)
    channel = turn.get("channel", "")
    receipts = []
    if channel and exp["approval"] != "refused":
        directory = signals.signals_dir_for_experiment(root, exp["id"])
        path = rt.completion_path(directory, channel)
        if not path.exists():
            return {"pending": {"directory": str(directory), "path": str(path)}}
        item = rv.load_json_strict(rv.read_text_rel(directory, path.name, max_bytes=1 << 20))
        if not isinstance(item, dict) or item.get("completion_channel") != channel:
            raise ValueError("supervisor receipt belongs to another channel")
        receipts.append(dict(channel=channel, mode=item.get("mode"), ok=item.get("ok") is True,
                             error=str(item.get("error") or "")[:300], path=str(path)))
    facts = dict(experiment=exp, progress=_progress(root, exp, receipts),
                 agent=dict(state="idle", pending_messages=0), in_flight=[], waits=[],
                 receipts_since_wake=receipts, handoff=None)
    if turn:
        facts["handoff"] = {key: turn[key][:800] for key in ("next_step", "evidence")}
    return dict(binding=binding, approval=approval, facts=facts)
