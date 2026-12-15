import type { EpisodeId } from "#kernel/episode-id.ts";
import type { DoneRepository } from "./done.repository.ts";
import type { DoneRecord, RunWork, WorkMessageKey } from "./done.types.ts";

/** One key as the memory store indexes it. */
function keyOf(key: WorkMessageKey): string {
  return JSON.stringify([key.recipient, key.idempotencyKey]);
}

/** The runs' results and current work, in memory: a test's, or a daemon's that keeps no store. */
export function createDoneRepositoryMemory(): DoneRepository {
  const records = new Map<EpisodeId, DoneRecord>();
  const works = new Map<EpisodeId, RunWork>();
  const cleared = new Set<EpisodeId>();
  const messageWorks = new Map<string, string>();
  const keyed = new Map<string, string>();
  return {
    record: (entry: DoneRecord): DoneRecord => {
      const kept = records.get(entry.episode);
      if (kept !== undefined) {
        return kept;
      }
      records.set(entry.episode, entry);
      return entry;
    },
    get: (episode: EpisodeId): DoneRecord | undefined => records.get(episode),
    setWork: (work: RunWork, key?: WorkMessageKey): void => {
      works.set(work.episode, work);
      cleared.delete(work.episode);
      messageWorks.set(work.messageId, work.workId);
      if (key !== undefined && !keyed.has(keyOf(key))) {
        keyed.set(keyOf(key), work.messageId);
      }
    },
    clearWork: (episode: EpisodeId): void => {
      if (works.has(episode)) {
        cleared.add(episode);
      }
    },
    workOf: (episode: EpisodeId): RunWork | undefined => {
      if (cleared.has(episode)) {
        return undefined;
      }
      return works.get(episode);
    },
    clearedWorkOf: (episode: EpisodeId): string | undefined => {
      if (!cleared.has(episode)) {
        return undefined;
      }
      return works.get(episode)?.workId;
    },
    workOfMessage: (messageId: string): string | undefined => messageWorks.get(messageId),
    messageOfKey: (key: WorkMessageKey): string | undefined => keyed.get(keyOf(key)),
  };
}
