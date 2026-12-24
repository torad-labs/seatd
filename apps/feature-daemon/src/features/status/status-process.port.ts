import type { SeatKind } from "#kernel/seat-classification.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { StatusLaunchSnapshot, StatusPressureSnapshot } from "./status.types.ts";

/**
 * The seat's row as the seats service holds it: its process, the work its caller labelled it with, its launch, the
 * pressure on its run, and whether its program changed scope.
 */
export interface StatusProcessPort {
  describe(seat: SeatName):
    | {
        readonly pid: number | undefined;
        readonly hasExited: boolean;
        readonly exitCode: number | undefined;
        readonly signal: string | undefined;
        readonly id?: string | undefined;
        readonly work: string | undefined;
        readonly launch?: StatusLaunchSnapshot | undefined;
        readonly kind?: SeatKind | undefined;
        readonly isEphemeral?: boolean | undefined;
        readonly tags?: Readonly<Record<string, string>> | undefined;
      }
    | undefined;
  /**
   * The pressure on the seat's current run and what it cost since the run began; undefined for a seat with no run of
   * its own. Read only by `status`, never by `list`.
   */
  pressure(seat: SeatName): StatusPressureSnapshot | undefined;
  /** Whether the seat's program runs in another scope than the seat's own. */
  hasChangedScope(seat: SeatName): boolean;
}
