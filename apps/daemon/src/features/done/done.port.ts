import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { DoneEpisode, RecordedEnd, UndeliveredWork } from "./done.types.ts";

/** One run as the episode store keeps it: the seat it belongs to, and its stamped end once it has one. */
export interface StoredEpisode {
  readonly seat: SeatName;
  readonly end: RecordedEnd | undefined;
}

/**
 * What the Done gate reads of the seats and their messages, and the one thing it does to a seat. The root builds it
 * over the seat service, the outbox and the turn inbox. Every read is synchronous, so a Done is decided in the one
 * dispatch step it arrives in, and nothing accepted in between can be missed.
 */
export interface DoneEpisodes {
  /**
   * The seat's live run now, by any name the seat answers to, or undefined. The run's seat is the name its process
   * was launched under.
   */
  liveRun(seat: SeatName): DoneEpisode | undefined;
  /** The name a seat is called by now: its launch name, or the one it was renamed to while its process runs. */
  nameOf(seat: SeatName): SeatName;
  /**
   * What was sent to this run and has not reached it. A typed message that carried `finishing`, the work id the Done
   * names, is that work, and is not counted.
   */
  undeliveredTo(run: DoneEpisode, finishing: string | undefined): UndeliveredWork;
  /**
   * Stops the run when it is still the seat's live run, through the seat's ordinary stop, and resolves once the
   * stop is issued. A run that already ended, or a later run under the same name, is left alone.
   */
  stop(run: DoneEpisode): Promise<void>;
  /** One run as the episode store keeps it, or undefined when it has no such run. */
  storedRun(episode: EpisodeId): StoredEpisode | undefined;
  /** The seat's newest run in the episode store, or undefined when it has none. */
  latestRun(seat: SeatName): EpisodeId | undefined;
}
