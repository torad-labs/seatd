import type { SeatName } from "#kernel/seat-name.ts";
import type { StatusLaunchSnapshot } from "./status.types.ts";

/** The seat's row as the seats service holds it: its process, the work its caller labelled it with, and its launch. */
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
      }
    | undefined;
}
