import type { LabelMap } from "#kernel/label-map.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatExit } from "./seat.types.ts";

/**
 * A generation's exit as seats publishes it: the process's code and signal, how its episode ended,
 * its pid and its labels (17-evaluation-layer.md section 4).
 */
export interface SeatExitReport extends SeatExit {
  /** The winning stamp's end in the `EPISODE_END_NAMES` spelling; undefined when no episode was opened. */
  readonly end: string | undefined;
  /** Undefined when the generation never had a process. */
  readonly pid: number | undefined;
  readonly labels: LabelMap;
}

export interface SeatSpawnedReport {
  readonly pid: number | undefined;
  readonly group: string | undefined;
  readonly isPipe: boolean;
  /**
   * Who asked for the launch, as `formatPrincipal` spells it. Null for a running process its caller registered again
   * after a restart of this daemon: whoever registers it again did not launch it, and who did is not kept.
   */
  readonly requester: string | null;
}

/** What seats tells events when a pipe's child is replaced under the same generation: the new leader's pid. */
export interface SeatReplacedReport {
  readonly pid: number;
}

/** What seats tells events. Exit is published exactly once per seat process, after its episode is stamped. */
export interface SeatNotices {
  /** A spawn under this name launched its process, so the name begins a new episode. A failed launch sends nothing. */
  started(seat: SeatName): void;
  /** A seat's process has launched and entered running state. */
  spawned?(seat: SeatName, notice: SeatSpawnedReport): void;
  /** A pipe seat's child was replaced under the same generation; the generation itself did not change. */
  replaced?(seat: SeatName, notice: SeatReplacedReport): void;
  exited(seat: SeatName, exit: SeatExitReport): void;
}
