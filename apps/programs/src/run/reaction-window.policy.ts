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

function workingSet(before: Cut, next: Cut): Cut {
  const scopes = Object.entries(next.keyedScopes ?? {}).map(([id, state]) => [
    id,
    { ...state, supersededKeys: state.supersededKeys.slice(-1) },
  ]);
  return {
    ...next,
    ...(next.keyedScopes && { keyedScopes: Object.fromEntries(scopes) }),
    ...(next.awakeables && { awakeables: witnesses(next.awakeables) }),
    ...(next.archivedReplies && { archivedReplies: next.archivedReplies.slice(-1) }),
    // Keep the last emitted chain through dispatch, receipt and cleanup.
    ...(next.microsteps &&
      next.microsteps !== before.microsteps && {
        microsteps: next.microsteps.slice(before.microsteps?.length ?? 0),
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
  const stale = seen.has(identity) && before.keyedScopes?.[input.scope]?.activeKey !== input.key;
  seen.add(identity);
  return stale;
}

export { rememberKey, workingSet };
