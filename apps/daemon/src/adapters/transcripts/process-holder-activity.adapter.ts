import { messageOf } from "@seatd/protocol/thrown-error";
import type {
  SeatObservedProcess,
  SeatProcessObservation,
} from "#features/seats/seat-process-inspection.port.ts";
import type { StatusProcessActivityObservation } from "#features/status/status.types.ts";
import type { ProcessOwner } from "./process-observation.adapter.ts";

interface InputWait {
  readonly sampledAt: number;
  readonly cpuTicks: number | null;
  readonly hasTerminalInputWait: boolean;
  readonly reason: string;
}

interface HolderActivityDeps {
  readonly readInput?:
    | ((pid: number, identity: string, options: { readonly cpuTicks: number }) => Promise<InputWait>)
    | undefined;
}

interface Sample {
  readonly owner: ProcessOwner | undefined;
  readonly snapshot: SeatProcessObservation;
  readonly activity: StatusProcessActivityObservation;
}

function withoutLocalRead(activity: StatusProcessActivityObservation): StatusProcessActivityObservation {
  return { ...activity, terminalInputCount: 0, hasUnresolvedWaits: true };
}

/** A first sample that holds one process, its seat's leader. */
interface LoneLeader {
  readonly owner: ProcessOwner;
  readonly snapshot: Extract<SeatProcessObservation, { readonly kind: "known" }>;
  readonly leader: SeatObservedProcess;
}

function hasWork(activity: StatusProcessActivityObservation): boolean {
  return activity.hasRunnable || activity.hasIoWait || (activity.cpuDeltaTicks ?? 0) > 0;
}

function sameOwner(left: ProcessOwner, right: ProcessOwner | undefined): boolean {
  return (
    right !== undefined &&
    left.pid === right.pid &&
    left.scope === right.scope &&
    left.startedAtMs === right.startedAtMs
  );
}

function combined(
  initial: LoneLeader,
  after: Sample,
  input: InputWait | undefined,
): StatusProcessActivityObservation {
  const { owner, snapshot, leader } = initial;
  const activity = withoutLocalRead(after.activity);
  if (hasWork(activity)) {
    return activity;
  }
  let current: SeatObservedProcess | undefined;
  if (after.snapshot.kind === "known" && after.snapshot.processes.length === 1) {
    [current] = after.snapshot.processes;
  }
  if (
    !sameOwner(owner, after.owner) ||
    current === undefined ||
    current.identity !== leader.identity ||
    current.pid !== leader.pid ||
    current.tasks.length !== 1 ||
    current.cpuTicks !== leader.cpuTicks ||
    activity.cpuDeltaTicks !== 0 ||
    after.snapshot.kind !== "known" ||
    snapshot.coverage !== after.snapshot.coverage ||
    snapshot.scopeIdentity !== after.snapshot.scopeIdentity
  ) {
    return {
      ...activity,
      uncertainties: [
        ...activity.uncertainties,
        "Owned process identity, CPU or membership changed while awaiting holder evidence.",
      ],
    };
  }
  if (input?.hasTerminalInputWait !== true || input.cpuTicks !== current.cpuTicks) {
    return {
      ...activity,
      uncertainties: [...activity.uncertainties, input?.reason ?? "Holder input evidence is unavailable."],
    };
  }
  return {
    ...activity,
    sampledAt: Math.min(activity.sampledAt, input.sampledAt),
    hasUnresolvedWaits: false,
    terminalInputCount: 1,
    terminalInputOrigin: "holder",
  };
}

export type { HolderActivityDeps };

/** A holder proves input interest only; the shared observer still owns all membership and CPU evidence. */
export async function holderActivity(
  deps: HolderActivityDeps,
  initial: Sample,
  options: { fresh(): Promise<Sample> },
): Promise<StatusProcessActivityObservation> {
  const base = withoutLocalRead(initial.activity);
  const { owner, snapshot } = initial;
  if (hasWork(base) || owner === undefined || snapshot.kind !== "known" || base.cpuDeltaTicks !== 0) {
    return base;
  }
  const [leader] = snapshot.processes;
  if (
    snapshot.processes.length !== 1 ||
    leader === undefined ||
    leader.pid !== owner.pid ||
    leader.tasks.length !== 1
  ) {
    return {
      ...base,
      uncertainties: [
        ...base.uncertainties,
        "Holder wait evidence covers only the direct terminal leader; other processes or threads remain unresolved.",
      ],
    };
  }
  let input: InputWait | undefined;
  try {
    input = await deps.readInput?.(leader.pid, leader.identity, { cpuTicks: leader.cpuTicks });
  } catch (error) {
    input = {
      sampledAt: Date.now(),
      cpuTicks: null,
      hasTerminalInputWait: false,
      reason: `The holder input observation could not be read: ${messageOf(error)}`,
    };
  }
  const after = await options.fresh();
  return combined({ owner, snapshot, leader }, after, input);
}
