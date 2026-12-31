import { apply } from "./proposal.policy.ts";
import type { Admission, AwakeableRecord, Cut } from "./reactions.types.ts";

function expireTimer(
  admission: Admission,
  before: Cut,
  options: { readonly seq: number; readonly at: number },
): Cut | undefined {
  const pendingTimer = before.timer;
  if (pendingTimer?.status !== "pending" || options.at < pendingTimer.deadline) {
    return undefined;
  }
  if (options.at >= before.deadline && before.deadline < pendingTimer.deadline) {
    return undefined;
  }
  const next: Cut & { values: NonNullable<Cut["values"]> } = {
    ...before,
    values: before.values ?? {},
    cause: options.seq,
    timer: { ...pendingTimer, status: "fired" },
  };
  return apply(admission, next, {
    seq: options.seq,
    at: options.at,
    id: pendingTimer.ruleId,
    intent: pendingTimer.after,
    eventPayload: pendingTimer.eventPayload,
  });
}

function expireAwakeable(
  admission: Admission,
  before: Cut,
  options: { readonly seq: number; readonly at: number },
): Cut | undefined {
  const pending = Object.values(before.awakeables ?? {}).find(
    (entry) => entry.status === "pending" && options.at >= entry.deadline,
  );
  if (!pending) {
    return undefined;
  }
  const updated: AwakeableRecord = { ...pending, status: "expired" };
  const next: Cut & { values: NonNullable<Cut["values"]> } = {
    ...before,
    values: before.values ?? {},
    cause: options.seq,
    awakeables: { ...before.awakeables, [pending.token]: updated },
  };
  return apply(admission, next, {
    seq: options.seq,
    at: options.at,
    id: pending.ruleId,
    intent: pending.onExpire,
  });
}

function hasPendingWaitRecord(before: Cut): boolean {
  if (before.timer?.status === "pending") {
    return true;
  }
  return Object.values(before.awakeables ?? {}).some((entry) => entry.status === "pending");
}

export { expireAwakeable, expireTimer, hasPendingWaitRecord };
