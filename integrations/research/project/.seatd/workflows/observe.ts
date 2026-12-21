// A local shadow reader, never a run or a second executor. Only the decision
// is imported. Do not import the authoring module, checks, agent, or a client.
import { choose, type Facts, type Memory } from "./research-policy.ts";

type Delivery = { channels: string[]; wait_ids: number[] };
type Event = {
  seq: number; kind: string; workflow_sha: string;
  facts: Facts; actions?: { type: string; why?: string }[];
  detail: Delivery & { message_id: string };
  acknowledged?: Delivery;
  outbox?: Delivery & { state: string; memory: Memory; workflow_sha: string };
};

export function compare(events: Event[]) {
  let memory: Memory = {};
  let decisions = 0, deliveries = 0, differences = 0, unconfirmed = 0;
  const discrepancies: { seq: number; issue: string }[] = [];
  const seen = new Set<string>();
  const mismatch = (seq: number, issue: string) => {
    differences++;
    if (discrepancies.length < 20) discrepancies.push({ seq, issue });
  };
  let pending: { sha: string; result: ReturnType<typeof choose> } | undefined;
  for (const event of events) {
    if (event.kind === "wake") {
      const { detail, outbox, acknowledged } = event;
      const expected = pending?.result.output;
      const matches = (item: Delivery) => expected &&
        JSON.stringify(item.channels) === JSON.stringify(expected.channels) &&
        JSON.stringify(item.wait_ids) === JSON.stringify(expected.wait_ids);
      if (!expected || !outbox || outbox.state !== "delivered" || seen.has(detail.message_id) ||
          event.workflow_sha !== pending?.sha || outbox.workflow_sha !== pending.sha ||
          !matches(detail) || !matches(outbox) || !acknowledged ||
          JSON.stringify([...acknowledged.channels].sort()) !== JSON.stringify([...expected.channels].sort()) ||
          JSON.stringify([...acknowledged.wait_ids].sort()) !== JSON.stringify([...expected.wait_ids].sort()) ||
          outbox.memory.woke_at_progress !== expected.memory.woke_at_progress ||
          outbox.memory.stalled !== expected.memory.stalled) {
        mismatch(event.seq, "delivery, notices or memory differ");
      }
      seen.add(detail.message_id);
      if (expected) memory = expected.memory;
      deliveries++;
      pending = undefined;
      continue;
    }
    if (event.kind === "wake-not-entered") {
      pending = undefined; // no memory advance or acknowledgment
      continue;
    }
    if (pending) unconfirmed++;
    pending = undefined;
    if (event.kind === "running") {
      memory = {};
      continue;
    }
    if (!event.facts) {
      mismatch(event.seq, "missing input snapshot");
      continue;
    }
    const result = choose(event.facts, memory);
    const action = event.kind === "pause" ? "pause" : event.actions?.[0]?.type ?? "quiet";
    const projected = ["refused", "framing"].includes(result.outcome) ? "pause" : result.outcome;
    if (action !== projected || (action === "wake" && event.actions?.[0]?.why !== result.output.reason)) {
      mismatch(event.seq, "decision or wake reason differs");
    }
    if (action === "wake") pending = { sha: event.workflow_sha, result };
    decisions++;
  }
  if (pending) unconfirmed++;
  return { matched: decisions > 0 && !unconfirmed && !differences, decisions, deliveries,
    unconfirmed, differences, discrepancies, last_seq: events.at(-1)?.seq ?? 0 };
}

if (import.meta.main) console.log(JSON.stringify(compare(JSON.parse(await Bun.stdin.text()))));
