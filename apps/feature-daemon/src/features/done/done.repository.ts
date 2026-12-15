import type { EpisodeId } from "#kernel/episode-id.ts";
import type { DoneRecord, RunWork } from "./done.types.ts";

/**
 * The runs' final results and current work, in `seatd.db`, keyed by episode so a run's answer never moves to a
 * later run under the same name. Synchronous, like every repository. Nothing is removed when a run ends: a result
 * is read for as long as the store keeps the run.
 */
export interface DoneRepository {
  /**
   * Records the run's result unless the run already has one, and answers the record the store keeps: the new one,
   * or the first, which is never replaced.
   */
  record(entry: DoneRecord): DoneRecord;
  get(episode: EpisodeId): DoneRecord | undefined;
  /** Makes this the run's current work, replacing any earlier one, and keeps it as its message's work id. */
  setWork(work: RunWork): void;
  /** The run has no current work: its latest accepted message carried no work id. Each message keeps its own. */
  clearWork(episode: EpisodeId): void;
  workOf(episode: EpisodeId): RunWork | undefined;
  /** The work id the message carried when it was accepted, or undefined for a message that carried none. */
  workOfMessage(messageId: string): string | undefined;
}
