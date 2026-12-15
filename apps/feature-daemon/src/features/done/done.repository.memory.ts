import type { EpisodeId } from "#kernel/episode-id.ts";
import type { DoneRepository } from "./done.repository.ts";
import type { DoneRecord, RunWork } from "./done.types.ts";

/** The runs' results and current work, in memory: a test's, or a daemon's that keeps no store. */
export function createDoneRepositoryMemory(): DoneRepository {
  const records = new Map<EpisodeId, DoneRecord>();
  const works = new Map<EpisodeId, RunWork>();
  const messageWorks = new Map<string, string>();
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
    setWork: (work: RunWork): void => {
      works.set(work.episode, work);
      messageWorks.set(work.messageId, work.workId);
    },
    clearWork: (episode: EpisodeId): void => {
      works.delete(episode);
    },
    workOf: (episode: EpisodeId): RunWork | undefined => works.get(episode),
    workOfMessage: (messageId: string): string | undefined => messageWorks.get(messageId),
  };
}
