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
  readonly group?: string | undefined;
  readonly isPipe?: boolean | undefined;
}

export interface SeatSpawnedReport {
  readonly pid: number | undefined;
  readonly group: string | undefined;
  readonly isPipe: boolean;
}

/** What seats tells events. Exit is published exactly once per seat process, after its episode is stamped. */
export interface SeatNotices {
  /** A spawn under this name launched its process, so the name begins a new episode. A failed launch sends nothing. */
  started(seat: SeatName): void;
  /** A seat's process has launched and entered running state. */
  spawned?(seat: SeatName, notice: SeatSpawnedReport): void;
  exited(seat: SeatName, exit: SeatExitReport): void;
}
