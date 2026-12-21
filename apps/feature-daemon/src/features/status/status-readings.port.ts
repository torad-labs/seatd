import type { TranscriptModelOutput } from "#kernel/model-output.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { StatusActivity } from "./status.types.ts";

export interface StatusReading {
  readonly state: StatusActivity["state"];
  readonly source: StatusActivity["source"];
  readonly uncertainty?: string;
  readonly at: number;
  /** What the seat's transcript said of its model's output when this reading was made; absent when it said nothing. */
  readonly model?: TranscriptModelOutput;
}

/**
 * Where each activity reading status makes is handed on: the state it assessed, the one its evidence reports, and
 * when it was observed. The daemon keeps each seat's record of activity from these (09-wire-protocol.md,
 * activityHistory), so the record never reads a seat again for itself.
 */
export interface StatusReadingsPort {
  noted(seat: SeatName, reading: StatusReading): void;
}
