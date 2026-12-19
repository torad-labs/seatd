import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { DoneRepository } from "./done.repository.ts";
import type { ClearedWork, DoneRecord, RunWork, WorkMessageKey } from "./done.types.ts";

interface KeyEntry {
  readonly order: number;
  readonly episode: EpisodeId;
  readonly recipient: SeatName;
  readonly idempotencyKey: string;
  readonly messageId: string;
}

function restoreMap<Key, Value>(target: Map<Key, Value>, saved: ReadonlyMap<Key, Value>): void {
  target.clear();
  for (const [key, value] of saved) {
    target.set(key, value);
  }
}

function restoreSet<Value>(target: Set<Value>, saved: ReadonlySet<Value>): void {
  target.clear();
  for (const value of saved) {
    target.add(value);
  }
}

interface MemoryDoneState {
  readonly records: Map<EpisodeId, DoneRecord>;
  readonly works: Map<EpisodeId, RunWork>;
  readonly cleared: Set<EpisodeId>;
  readonly messageWorks: Map<string, string>;
  readonly keyEntries: KeyEntry[];
  readonly revisions: Map<EpisodeId, number>;
  nextKeyOrder: number;
  nextRevision: number;
}

function bumpRevision(state: MemoryDoneState, episode: EpisodeId): number {
  const revision = state.nextRevision;
  state.nextRevision += 1;
  state.revisions.set(episode, revision);
  return revision;
}

function clearWorkIn(state: MemoryDoneState, episode: EpisodeId): ClearedWork | undefined {
  let active: RunWork | undefined;
  if (!state.cleared.has(episode)) {
    active = state.works.get(episode);
  }
  if (active !== undefined) {
    state.cleared.add(episode);
  }
  const revision = bumpRevision(state, episode);
  if (active === undefined) {
    return;
  }
  return { episode, work: active, revision };
}

function restoreWorkIn(state: MemoryDoneState, saved: ClearedWork): void {
  if (state.revisions.get(saved.episode) !== saved.revision || state.records.has(saved.episode)) {
    return;
  }
  const current = state.works.get(saved.episode);
  if (
    !state.cleared.has(saved.episode) ||
    current === undefined ||
    current.workId !== saved.work.workId ||
    current.messageId !== saved.work.messageId
  ) {
    return;
  }
  state.cleared.delete(saved.episode);
  bumpRevision(state, saved.episode);
}

function checkpointOf(state: MemoryDoneState): () => void {
  const savedRecords = new Map(state.records);
  const savedWorks = new Map(state.works);
  const savedCleared = new Set(state.cleared);
  const savedMessageWorks = new Map(state.messageWorks);
  const savedKeyEntries = [...state.keyEntries];
  const savedRevisions = new Map(state.revisions);
  const { nextKeyOrder, nextRevision } = state;
  return (): void => {
    restoreMap(state.records, savedRecords);
    restoreMap(state.works, savedWorks);
    restoreSet(state.cleared, savedCleared);
    restoreMap(state.messageWorks, savedMessageWorks);
    state.keyEntries.splice(0, state.keyEntries.length, ...savedKeyEntries);
    restoreMap(state.revisions, savedRevisions);
    state.nextKeyOrder = nextKeyOrder;
    state.nextRevision = nextRevision;
  };
}

function setWorkIn(state: MemoryDoneState, work: RunWork, key?: WorkMessageKey): void {
  state.works.set(work.episode, work);
  state.cleared.delete(work.episode);
  state.messageWorks.set(work.messageId, work.workId);
  if (key !== undefined) {
    state.keyEntries.push({
      order: state.nextKeyOrder,
      episode: work.episode,
      recipient: key.recipient,
      idempotencyKey: key.idempotencyKey,
      messageId: work.messageId,
    });
    state.nextKeyOrder += 1;
  }
  bumpRevision(state, work.episode);
}

/** A memory store of runs' results and current work, with checkpointing for memory transactions. */
export type DoneRepositoryMemory = DoneRepository & { checkpoint(): () => void };

/** The runs' results and current work, in memory: a test's, or a daemon's that keeps no store. */
export function createDoneRepositoryMemory(): DoneRepositoryMemory {
  const state: MemoryDoneState = {
    records: new Map(),
    works: new Map(),
    cleared: new Set(),
    messageWorks: new Map(),
    keyEntries: [],
    revisions: new Map(),
    nextKeyOrder: 0,
    nextRevision: 1,
  };
  return {
    record: (entry: DoneRecord): DoneRecord => {
      const kept = state.records.get(entry.episode);
      if (kept !== undefined) {
        return kept;
      }
      state.records.set(entry.episode, entry);
      return entry;
    },
    get: (episode: EpisodeId): DoneRecord | undefined => state.records.get(episode),
    setWork: (work: RunWork, key?: WorkMessageKey): void => setWorkIn(state, work, key),
    clearWork: (episode: EpisodeId): ClearedWork | undefined => clearWorkIn(state, episode),
    restoreWork: (saved: ClearedWork): void => restoreWorkIn(state, saved),
    renameRecipient: (episode: EpisodeId, seat: SeatName): void => {
      for (let index = 0; index < state.keyEntries.length; index += 1) {
        const entry = state.keyEntries[index];
        if (entry !== undefined && entry.episode === episode) {
          state.keyEntries[index] = { ...entry, recipient: seat };
        }
      }
    },
    workOf: (episode: EpisodeId): RunWork | undefined => {
      if (state.cleared.has(episode)) {
        return;
      }
      return state.works.get(episode);
    },
    clearedWorkOf: (episode: EpisodeId): string | undefined => {
      if (!state.cleared.has(episode)) {
        return;
      }
      return state.works.get(episode)?.workId;
    },
    workOfMessage: (messageId: string): string | undefined => state.messageWorks.get(messageId),
    messageOfKey: (key: WorkMessageKey): string | undefined =>
      state.keyEntries.find(
        (entry) => entry.recipient === key.recipient && entry.idempotencyKey === key.idempotencyKey,
      )?.messageId,
    checkpoint: (): (() => void) => checkpointOf(state),
  };
}
