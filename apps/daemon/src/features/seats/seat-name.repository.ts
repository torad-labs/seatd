import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/**
 * A live seat renamed while its process runs (docs/architecture.md section 5): the name its process was launched
 * under, which its `SEATD_SEAT` carries and every part of the daemon keys it by, and the name it is called now. Kept
 * for the episode that was running at the rename, so the next daemon that takes the seat over from the terminal
 * holder calls it by the new name and still answers to the old one.
 */
export interface StoredSeatName {
  /** The name the seat's process was launched under. */
  readonly seat: SeatName;
  /** The name it is called now. */
  readonly name: SeatName;
  readonly episode: EpisodeId;
  /**
   * The seat is a pipe seat, whose caller, not the terminal holder, keeps its process across a restart of the daemon
   * and registers it again, so the rename waits for that rather than for the holder's takeover.
   */
  readonly isPipe: boolean;
}

/** The renames of seats whose processes still run, one per launched name, in `seatd.db`. */
export interface SeatNameRepository {
  list(): readonly StoredSeatName[];
  /** Inserts the rename, or replaces the one for the same launched name. */
  put(entry: StoredSeatName): void;
  remove(seat: SeatName): void;
}
