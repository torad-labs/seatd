import type { SeatRow } from "@seatd/protocol/verb-results-roster";

/** A list row of a running idle seat with pid 1, and nothing else said, but for the fields given. */
export function seatRow(seat: string, fields: Partial<SeatRow> = {}): SeatRow {
  return {
    seat,
    pid: 1,
    episodeLabel: undefined,
    hasExited: false,
    exitCode: undefined,
    signal: undefined,
    workDir: undefined,
    group: undefined,
    activity: "idle",
    work: undefined,
    isPipe: false,
    launchedAs: undefined,
    ...fields,
  };
}
