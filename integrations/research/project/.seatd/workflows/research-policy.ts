// The one pure decision used by the managed workflow and read-only legacy observation.
export interface Facts {
  agent: { state: string; pending_messages: number };
  progress: string;
  experiment?: {
    id: string; protocol_path: string; next_gate?: string; missing?: string[];
    approval?: string; human_decision_pending?: boolean; error?: string;
  };
  waits: { wait_id: number; resolved: boolean; kind: string; target: string; resolution?: string; reason: string }[];
  receipts_since_wake: { channel: string; mode: string; ok: boolean; error?: string; path?: string }[];
  in_flight: { channel: string; mode: string }[];
  handoff?: { next_step: string; evidence: string };
}
export interface Memory { woke_at_progress?: string; stalled?: number }

function notices(facts: Facts) {
  // Preserve the old whole-line budget and order. A receipt omitted from the
  // brief must not count as delivered in a shadow comparison.
  const channels: string[] = [], wait_ids: number[] = [];
  const items = facts.receipts_since_wake.map(r => {
    const verdict = r.ok ? "ok" : "FAILED: " + (r.error || "see its receipt");
    const path = r.path ? ", or the file " + r.path : "";
    return { priority: r.ok ? 2 : 0, key: r.channel as string | number,
      text: "- Receipt " + r.channel + " (" + (r.mode ?? "None") + ") landed (" + verdict +
        "). Read it with experiment_status completion_channel " + r.channel + path + "." };
  });
  for (const w of facts.waits.filter(w => w.resolved)) {
    items.push({ priority: 1, key: w.wait_id, text: "- Wait " + w.wait_id + " (" + w.kind + " " +
      w.target + "): " + w.resolution + ". You were waiting for: " + w.reason });
  }
  let text = "Since your last wake:";
  for (const item of items.sort((a, b) => a.priority - b.priority)) {
    const chars = Array.from(item.text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ""));
    const raw = chars.length > 700 ? chars.slice(0, 660).join("") + "\n[cut at the loop's length limit]" : chars.join("");
    const line = raw.trim().replace(/\s+/g, " ");
    if (Array.from(text + "\n" + line).length > 2940) break;
    text += "\n" + line;
    if (typeof item.key === "number") wait_ids.push(item.key);
    else channels.push(item.key);
  }
  return { channels, wait_ids, text: items.length ? text : "" };
}

export function choose(facts: Facts, memory: Memory) {
  const exp = facts.experiment;
  const hold = (outcome: "pause" | "quiet" | "framing" | "refused", reason: string) => ({
    outcome, output: { memory: outcome === "pause" ? {} : memory, reason, brief: "", channels: [], wait_ids: [] },
  });
  if (exp?.approval === "refused") return hold("refused", "Framing refused");
  if (exp?.human_decision_pending) return hold("framing", "Framing approval required");
  if (facts.agent.state === "exited") return hold("pause", "The agent's session exited");
  if (facts.agent.state !== "idle" || facts.agent.pending_messages) return hold("quiet", "Agent unavailable");
  const resolved = facts.waits.filter(w => w.resolved);
  const waiting = facts.waits.filter(w => !w.resolved);
  const landed = facts.receipts_since_wake;
  const failed = landed.some(r => !r.ok);
  if ((waiting.length || facts.in_flight.length) && !resolved.length && !failed) return hold("quiet", "Work in flight");
  const stalled = facts.progress === memory.woke_at_progress ? (memory.stalled ?? 0) + 1 : 0;
  if (stalled >= 3) return hold("pause", "Three wakes with no new commit, edit, gate or receipt");

  const reason = failed ? "something failed" : resolved.length || landed.length ? "something finished" : "idle with nothing in flight";
  const { channels, wait_ids, text } = notices(facts);
  const lines = [
    "[research loop] " + reason,
    facts.handoff && "Your last handoff: next step: " + facts.handoff.next_step + "\n  evidence: " + facts.handoff.evidence,
    (resolved.length || landed.length) ? resolved.length + " wait(s) resolved and " + landed.length + " receipt(s) landed" +
      (failed ? ", " + landed.filter(r => !r.ok).length + " of them FAILED" : "") : "",
    ...waiting.map(w => "Still waiting on " + w.kind + " " + w.target + ": " + w.reason),
    ...facts.in_flight.map(f => "Still running: " + f.mode + " " + f.channel + ". Do not launch it again."),
    exp && "Experiment " + exp.id + " (" + exp.protocol_path + "): " +
      (exp.error ?? ("next gate " + (exp.next_gate || "none left: ready for closeout"))),
    ...(exp?.missing ?? []).map(item => "  missing: " + item),
    text,
  ];
  const brief = lines.filter(Boolean).join("\n");
  return { outcome: "wake", output: { memory: { woke_at_progress: facts.progress, stalled }, reason, brief, channels, wait_ids } };
}

export function decide({ inputs: [facts, previous] }: { inputs: [Facts, Memory] }) {
  return choose(facts, previous);
}
