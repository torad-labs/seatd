import type { SeatProcessObservation } from "#features/seats/seat-process-inspection.port.ts";
import type { StatusProcessActivityObservation } from "#features/status/status.types.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { type HolderActivityDeps, holderActivity } from "./process-holder-activity.adapter.ts";
import type { ProcessOwner } from "./process-observation.adapter.ts";
import { ownerKeyOf } from "./process-reads.policy.ts";

const MAX_HISTORY = 256;

/**
 * Where a seat's processes are read: the daemon's seat reader, which answers none when the seat's files do not let
 * it read them in time (docs/architecture.md, Reading the seats).
 */
interface ProcessReads {
  processes(
    seat: SeatName,
    request: { readonly owner: ProcessOwner; readonly isFresh: boolean },
  ): Promise<SeatProcessObservation | undefined>;
}

interface ActivitySample {
  readonly snapshot: SeatProcessObservation;
  readonly activity: StatusProcessActivityObservation;
}

function unknownAt(sampledAt: number, reason: string): StatusProcessActivityObservation {
  return {
    sampledAt,
    coverage: "unknown",
    processCount: 0,
    cpuDeltaTicks: undefined,
    hasRunnable: false,
    hasIoWait: false,
    hasUnresolvedWaits: false,
    terminalInputCount: 0,
    isComplete: false,
    uncertainties: [reason],
  };
}

/**
 * Whether two answers are the one sample: the seat reader answers a copy of the sample its observer keeps for a
 * moment, so the same sample is one taken at the same time that reads the same, never a later one.
 */
function isSameSample(before: SeatProcessObservation, after: SeatProcessObservation): boolean {
  return before === after || (before.sampledAt === after.sampledAt && Bun.deepEquals(before, after));
}

function unknownSample(reason: string): ActivitySample {
  const activity = unknownAt(Date.now(), reason);
  return { activity, snapshot: { kind: "unknown", sampledAt: activity.sampledAt, reason } };
}

function cpuDelta(
  snapshot: SeatProcessObservation,
  before: SeatProcessObservation | undefined,
): number | undefined {
  if (snapshot.kind !== "known" || before?.kind !== "known") {
    return undefined;
  }
  const previous = new Map(
    before.processes.map((process) => [`${process.pid}:${process.identity}`, process.cpuTicks]),
  );
  let ticks = 0;
  for (const process of snapshot.processes) {
    const old = previous.get(`${process.pid}:${process.identity}`);
    if (old !== undefined && process.cpuTicks < old) {
      return undefined;
    }
    ticks += process.cpuTicks - (old ?? 0);
  }
  return ticks;
}

function activityOfSnapshot(
  snapshot: SeatProcessObservation,
  before: SeatProcessObservation | undefined,
): StatusProcessActivityObservation {
  if (snapshot.kind === "unknown") {
    return unknownAt(snapshot.sampledAt, snapshot.reason);
  }
  const uncertainties: string[] = [];
  if (snapshot.coverage === "tree") {
    uncertainties.push("No unique seat scope is available; detached processes may be unobserved.");
  }
  return {
    sampledAt: snapshot.sampledAt,
    coverage: snapshot.coverage,
    processCount: snapshot.processes.length,
    cpuDeltaTicks: cpuDelta(snapshot, before),
    hasRunnable: snapshot.processes.some((process) => process.run === "running"),
    hasIoWait: snapshot.processes.some((process) => process.run === "blocked"),
    hasUnresolvedWaits: snapshot.processes.some(
      (process) => !process.hasTerminalInputWait || process.tasks.length !== 1,
    ),
    terminalInputCount: snapshot.processes.filter((process) => process.hasTerminalInputWait).length,
    isComplete: true,
    uncertainties,
  };
}

/** Project the shared ownership snapshot; status never enumerates transcript file descriptors here. */
function createProcessActivityReader(
  deps: {
    readonly reads: ProcessReads;
    processOf(seat: SeatName): ProcessOwner | undefined;
  } & HolderActivityDeps,
): (seat: SeatName) => Promise<StatusProcessActivityObservation> {
  const history = new Map<string, ActivitySample>();
  const read = async (
    seat: SeatName,
    options: { readonly isFresh?: boolean } = {},
  ): Promise<ActivitySample & { readonly owner: ProcessOwner | undefined }> => {
    const owner = deps.processOf(seat);
    if (owner === undefined) {
      return { owner, ...unknownSample("No live seat process identity is available.") };
    }
    const key = `${seat}:${ownerKeyOf(owner)}`;
    const snapshot = await deps.reads.processes(seat, { owner, isFresh: options.isFresh === true });
    if (snapshot === undefined) {
      return { owner, ...unknownSample("The seat's processes could not be read in time.") };
    }
    const before = history.get(key);
    if (before !== undefined && isSameSample(before.snapshot, snapshot)) {
      return { ...before, owner };
    }
    const activity = activityOfSnapshot(snapshot, before?.snapshot);
    if (history.size >= MAX_HISTORY && !history.has(key)) {
      history.clear();
    }
    history.set(key, { snapshot, activity });
    return { owner, snapshot, activity };
  };
  return async (seat: SeatName): Promise<StatusProcessActivityObservation> => {
    const initial = await read(seat);
    if (deps.readInput === undefined) {
      return {
        ...initial.activity,
        terminalInputCount: 0,
        hasUnresolvedWaits: true,
        uncertainties: [
          ...initial.activity.uncertainties,
          "Input ownership of the allocated seat PTY is unavailable without holder evidence.",
        ],
      };
    }
    return await holderActivity(deps, initial, { fresh: () => read(seat, { isFresh: true }) });
  };
}

export { createProcessActivityReader, type ProcessReads };
