import { syncAgySessionsOnce } from "./agy-mirror.service.ts";
import type { AgyConversationSummary, AgyMirrorDeps, AgyMirrorStats } from "./agy-mirror.types.ts";

/*
 * `seatd-pipe --sync-agy --watch` mirrors a conversation when `agy` writes it, not on a clock. Each conversation's
 * transcript is watched, and so is `agy`'s summaries database, which tells of a new conversation and of a renamed one.
 * A change wakes the mirror, which syncs only the conversations it names. `agy` writes the database's log before the
 * row it adds can be read, and the file event comes with that write, so a change there is looked at again a second
 * later, when the row can be read. Behind the watches, a full pass every five
 * minutes catches whatever a watch missed. Where a watch cannot hold, the mirror looks every five seconds, as it
 * did for every conversation before: while a conversation's transcript has no watch (its folder not made yet), while
 * the summaries database has none, and while a live session owns a conversation, so the mirror takes the conversation
 * up within five seconds of its owner letting go.
 */

/** How often every conversation is synced, whatever the watches said. */
const FULL_PASS_MS = 300_000;
/** How long after a change to the summaries the mirror looks again, once the row it told of can be read. */
const SETTLE_LOOK_MS = 1000;
/** How often a conversation with no watch is looked at: the mirror's old interval, so none is later than before. */
const UNWATCHED_LOOK_MS = 5000;

interface Closable {
  close(): void;
}

interface WatchCallbacks {
  onEvent(): void;
  /** The watch has ended and should be made again. */
  onError(): void;
}

/** What the mirror watches, each telling of a change; undefined where the host cannot watch it. */
interface MirrorWatchEdges {
  watchSummaries(callbacks: WatchCallbacks): Closable | undefined;
  watchTranscript(conversationId: string, callbacks: WatchCallbacks): Promise<Closable | undefined>;
  /** Monotonic milliseconds. */
  now(): number;
}

interface MirrorWatch {
  /** One pass: the full one when it is due, or the conversations a change named. */
  runPass(): Promise<AgyMirrorStats | undefined>;
  /** How long the mirror may sleep before its next pass, unless a change wakes it. */
  sleepMs(): number;
  close(): void;
}

interface WatchState {
  readonly deps: AgyMirrorDeps;
  readonly edges: MirrorWatchEdges;
  wake(): void;
  readonly watched: Map<string, Closable>;
  /** Conversations listed with no watch yet. */
  readonly unwatched: Set<string>;
  /** Conversations a transcript event named since the last pass. */
  readonly changed: Set<string>;
  /** Each listed conversation's title and step count when last seen, so a pass syncs those that differ. */
  readonly seen: Map<string, string>;
  /** Conversations a live session owned at the last pass, which the mirror leaves to it. */
  owned: ReadonlySet<string>;
  summaries: Closable | undefined;
  nextFullAt: number | undefined;
  /** When the mirror looks again after a change to the summaries. */
  lookAgainAt: number | undefined;
}

async function attach(state: WatchState, conversationId: string): Promise<void> {
  state.unwatched.add(conversationId);
  const transcriptWatch = await state.edges.watchTranscript(conversationId, {
    onEvent: (): void => {
      state.changed.add(conversationId);
      state.wake();
    },
    onError: (): void => {
      state.watched.delete(conversationId);
      state.unwatched.add(conversationId);
      state.wake();
    },
  });
  if (transcriptWatch !== undefined) {
    state.watched.set(conversationId, transcriptWatch);
    state.unwatched.delete(conversationId);
  }
}

function watchSummaries(state: WatchState): void {
  state.summaries ??= state.edges.watchSummaries({
    onEvent: (): void => {
      state.lookAgainAt = state.edges.now() + SETTLE_LOOK_MS;
      state.wake();
    },
    onError: (): void => {
      state.summaries = undefined;
      state.wake();
    },
  });
}

/** Watches what is not watched yet, and names the conversations this pass syncs, with those owners let go. */
async function namedBy(
  state: WatchState,
  conversations: readonly AgyConversationSummary[],
  owned: ReadonlySet<string>,
): Promise<ReadonlySet<string>> {
  watchSummaries(state);
  const released = [...state.owned].filter((id: string): boolean => !owned.has(id));
  const named = new Set([...state.changed, ...state.unwatched, ...released]);
  state.changed.clear();
  // A copy, so a caller that keeps its set and changes it does not change what this pass saw.
  state.owned = new Set(owned);
  for (const { conversationId, title, stepCount } of conversations) {
    const seen = `${title}\u0000${stepCount}`;
    if (state.seen.get(conversationId) !== seen) {
      state.seen.set(conversationId, seen);
      named.add(conversationId);
    }
  }
  const toWatch = [...named].filter((id: string): boolean => !state.watched.has(id));
  await Promise.all(toWatch.map((id: string): Promise<void> => attach(state, id)));
  return named;
}

async function runPass(state: WatchState): Promise<AgyMirrorStats | undefined> {
  const [conversations, owned] = await Promise.all([
    state.deps.listConversations(),
    state.deps.activeOwnedSessionIds(),
  ]);
  // Watches go on before the pass reads, so nothing written while it reads goes unseen.
  const named = await namedBy(state, conversations, owned);
  const now = state.edges.now();
  if (state.lookAgainAt !== undefined && now >= state.lookAgainAt) {
    state.lookAgainAt = undefined;
  }
  if (state.nextFullAt === undefined || now >= state.nextFullAt) {
    state.nextFullAt = now + FULL_PASS_MS;
    return await syncAgySessionsOnce(state.deps, { conversations, owned });
  }
  if (named.size === 0) {
    return undefined;
  }
  return await syncAgySessionsOnce(state.deps, { only: named, conversations, owned });
}

/** Whether something the mirror needs to see has no watch, so it looks on the old clock. */
function isLooking(state: WatchState): boolean {
  return state.unwatched.size > 0 || state.owned.size > 0 || state.summaries === undefined;
}

function sleepMsOf(state: WatchState): number {
  const now = state.edges.now();
  let wakeAt = state.nextFullAt ?? now;
  if (isLooking(state)) {
    wakeAt = Math.min(wakeAt, now + UNWATCHED_LOOK_MS);
  }
  if (state.lookAgainAt !== undefined) {
    wakeAt = Math.min(wakeAt, state.lookAgainAt);
  }
  return Math.max(0, wakeAt - now);
}

function createMirrorWatch(deps: AgyMirrorDeps, edges: MirrorWatchEdges, wake: () => void): MirrorWatch {
  const state: WatchState = {
    deps,
    edges,
    wake,
    watched: new Map(),
    unwatched: new Set(),
    changed: new Set(),
    seen: new Map(),
    owned: new Set(),
    summaries: undefined,
    nextFullAt: undefined,
    lookAgainAt: undefined,
  };
  return {
    runPass: (): Promise<AgyMirrorStats | undefined> => runPass(state),
    sleepMs: (): number => sleepMsOf(state),
    close: (): void => {
      state.summaries?.close();
      for (const transcriptWatch of state.watched.values()) {
        transcriptWatch.close();
      }
      state.watched.clear();
    },
  };
}

export type { MirrorWatch, MirrorWatchEdges, WatchCallbacks };
export { createMirrorWatch, FULL_PASS_MS, SETTLE_LOOK_MS, UNWATCHED_LOOK_MS };
