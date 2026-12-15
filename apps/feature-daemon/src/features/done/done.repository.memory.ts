import type { EpisodeId } from "#kernel/episode-id.ts";
import type { DoneRepository } from "./done.repository.ts";
import type { DoneRecord, RunWork } from "./done.types.ts";

/** The runs' results and current work, in memory: a test's, or a daemon's that keeps no store. */
export function createDoneRepositoryMemory(): DoneRepository {
  const records = new Map<EpisodeId, DoneRecord>();
  const works = new Map<EpisodeId, RunWork>();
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
    },
    workOf: (episode: EpisodeId): RunWork | undefined => works.get(episode),
  };
}
