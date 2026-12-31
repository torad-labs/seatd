import { isKeyActiveOrQueued } from "./keyed.policy.ts";
import type { AwakeableRecord, Cut, Input } from "./reactions.types.ts";

// Each entry keeps the live working set. The immutable inputs own key identity;
// settled callbacks also remain in the token table. A resolved port is proof
// even after another event, so keep its latest witness, not just pending work.
function witnesses(records: Readonly<Record<string, AwakeableRecord>>): Record<string, AwakeableRecord> {
  const latest = new Map<string, AwakeableRecord>();
  for (const record of Object.values(records)) {
    let key = record.token;
    if (record.status !== "pending") {
      key = JSON.stringify([record.status, record.port]);
    }
    latest.set(key, record);
  }
  return Object.fromEntries(Array.from(latest.values(), (record) => [record.token, record]));
}

function emissions(trace: NonNullable<Cut["microsteps"]>): NonNullable<Cut["microsteps"]> {
  const latest = new Map<string, number>();
  for (const [index, step] of trace.entries()) {
    latest.set(step.rule, index);
  }
  return trace.filter((step, index) => latest.get(step.rule) === index);
}

function workingSet(before: Cut, next: Cut): Cut {
  const scopes = Object.entries(next.keyedScopes ?? {}).map(([id, state]) => [
    id,
    { ...state, supersededKeys: state.supersededKeys.slice(-1) },
  ]);
  const { timer, ...rest } = next;
  return {
    ...rest,
    ...(timer?.status === "pending" && { timer }),
    ...(next.keyedScopes && { keyedScopes: Object.fromEntries(scopes) }),
    ...(next.awakeables && { awakeables: witnesses(next.awakeables) }),
    ...(next.archivedReplies && { archivedReplies: next.archivedReplies.slice(-1) }),
    // Finite programs expose the complete trace at settlement. Services
    // retain the last emission per rule, in order, across later chains.
    ...(next.mode === "service" &&
      next.microsteps &&
      next.microsteps !== before.microsteps && {
        microsteps: emissions(next.microsteps),
      }),
  };
}

// Replay derives the same predicate as the journal index, including keys
// first seen in a pre-upgrade prefix. Never trust a recorded stale flag.
function rememberKey(seen: Set<string>, before: Cut, input: Input): boolean {
  if (input.kind !== "keyed") {
    return false;
  }
  const identity = JSON.stringify([input.scope, input.key]);
  const stale = seen.has(identity) && !isKeyActiveOrQueued(before, input.scope, input.key);
  seen.add(identity);
  return stale;
}

export { rememberKey, workingSet };
