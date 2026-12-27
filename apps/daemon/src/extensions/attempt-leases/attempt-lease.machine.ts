import { sameBinding } from "./attempt-lease.policy.ts";
import type { Active, Binding, EndReason, Environment, Quarantine } from "./attempt-lease.types.ts";

type Change =
  | { readonly action: "reserve"; readonly admission: Omit<Active, "state" | "endReason" | "fence"> }
  | (Binding & {
      readonly action: "renew";
      readonly expiresAtMs: number;
      readonly previous: number | undefined;
      readonly canRenew: boolean;
    })
  | (Binding & { readonly action: "release" | "revoke" | "reset" });

interface Transition {
  readonly row: Environment;
  readonly isReplay: boolean;
}

function endLease(row: Active, endReason: EndReason): Quarantine {
  return { ...row, state: "quarantined", endReason };
}

function reserve(
  row: Environment | undefined,
  event: Extract<Change, { action: "reserve" }>,
): Transition | undefined {
  const { admission } = event;
  if (row !== undefined && row.environmentId !== admission.environmentId) {
    return undefined;
  }
  if (row === undefined || row.state === "available") {
    const fence = (row?.fence ?? 0) + 1;
    if (!Number.isSafeInteger(fence)) {
      return undefined;
    }
    return { row: { ...admission, fence, state: "leased", endReason: null }, isReplay: false };
  }
  if (
    row.state === "leased" &&
    row.episodeId === admission.episodeId &&
    row.runId === admission.runId &&
    row.generation === admission.generation
  ) {
    return { row, isReplay: true };
  }
  return undefined;
}

function changeBinding(
  row: Active | Quarantine,
  event: Exclude<Change, { action: "reserve" }>,
  now: number,
): Transition | undefined {
  switch (event.action) {
    case "renew":
      if (row.state !== "leased") {
        return undefined;
      }
      if (event.previous !== undefined) {
        return { row: { ...row, expiresAtMs: event.previous }, isReplay: true };
      }
      if (event.canRenew && event.expiresAtMs > now && Number.isSafeInteger(event.expiresAtMs)) {
        return { row: { ...row, expiresAtMs: event.expiresAtMs }, isReplay: false };
      }
      return undefined;
    case "reset":
      if (row.state === "quarantined") {
        return {
          row: { environmentId: row.environmentId, fence: row.fence, state: "available" },
          isReplay: false,
        };
      }
      return undefined;
    case "release":
    case "revoke": {
      const ends = { release: "released", revoke: "revoked" } as const;
      const reason = ends[event.action];
      if (row.state === "leased") {
        return { row: endLease(row, reason), isReplay: false };
      }
      if (row.endReason === reason) {
        return { row, isReplay: true };
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

/** Expiry and loss of the live generation are independent end transitions, committed even on refusal. */
export function transitionLease(
  row: Environment | undefined,
  event: Change,
  options: { readonly now: number; readonly receipt?: Binding | undefined },
): Transition | undefined {
  if (row?.state === "leased" && row.expiresAtMs <= options.now) {
    return undefined;
  }
  if (event.action === "reserve") {
    return reserve(row, event);
  }
  if (row === undefined) {
    return undefined;
  }
  if (row.state === "available") {
    if (
      event.action === "reset" &&
      row.fence === event.fence &&
      row.environmentId === event.environmentId &&
      options.receipt !== undefined &&
      sameBinding(event, options.receipt)
    ) {
      return { row, isReplay: true };
    }
    return undefined;
  }
  if (!sameBinding(row, event)) {
    return undefined;
  }
  return changeBinding(row, event, options.now);
}

export type { Change };
export { endLease };
