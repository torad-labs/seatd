import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ClearedWork, DoneRecord, RecordedMessageKey, RunWork, WorkMessageKey } from "./done.types.ts";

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
  /**
   * Makes this the run's current work, replacing any earlier one, and keeps it as its message's work id, with the key
   * the message was accepted under when it had one.
   */
  setWork(work: RunWork, key?: WorkMessageKey): void;
  /**
   * The run has no current work: its latest accepted input carried no work id. The work it had is kept as cleared, and
   * each message keeps its own. Returns the cleared active work and its revision when there was active work to clear.
   */
  clearWork(episode: EpisodeId): ClearedWork | undefined;
  /**
   * Restores the cleared work when nothing changed the run's work since that clear and the run has no recorded Done.
   */
  restoreWork(cleared: ClearedWork): void;
  /**
   * Records a name-addressed caller key accepted for `entry.episode` under every name in `entry.recipients`, so
   * retries addressed by any of those names — or by a name the run later folds to — answer this message's receipt.
   */
  recordKey(entry: RecordedMessageKey): void;
  /**
   * Adds `seat` as an alias for every keyed message recorded for `episode` when a renamed seat's run folds to its
   * new name, preserving the original accepted addresses.
   */
  renameRecipient(episode: EpisodeId, seat: SeatName): void;
  /** The run's current work, or undefined when it has none or a later input cleared it. */
  workOf(episode: EpisodeId): RunWork | undefined;
  /** The work id a later input without one cleared from the run, or undefined. */
  clearedWorkOf(episode: EpisodeId): string | undefined;
  /** The first name-addressed message accepted under this address and key, across all the seat's runs. */
  messageOfKey(key: WorkMessageKey): string | undefined;
  /** The work id the message carried when it was accepted, or undefined for a message that carried none. */
  workOfMessage(messageId: string): string | undefined;
}
