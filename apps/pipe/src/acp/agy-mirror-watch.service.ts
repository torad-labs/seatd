import { type ConversationOutcome, syncAgySessionsOnce } from "./agy-mirror.service.ts";
import type { AgyConversationSummary, AgyMirrorDeps, AgyMirrorStats } from "./agy-mirror.types.ts";
import type { Closable, MirrorWatch, MirrorWatchEdges, WatchState } from "./agy-mirror-watch.types.ts";

/*
 * `seatd-pipe --sync-agy --watch` mirrors a conversation when `agy` writes it, not on a clock. Each conversation's
 * transcript is watched, and so is `agy`'s summaries database, which tells of a new conversation and of a renamed one.
 * A change wakes the mirror, which syncs only the conversations it names. `agy` writes the database's log before the
 * row it adds can be read, and the file event comes with that write, so a change there is looked at again a second
 * later, when the row can be read.
 *
 * Behind the watches, a full pass every five minutes catches whatever a watch missed, makes again the watch of any
 * conversation it found written to unannounced, and of the summaries when a change there went unannounced, and forgets
 * conversations no longer listed. A pass that fails is followed by the next on the old clock, never at once, and a
 * failed full pass is the next one. Where a watch cannot
 * hold, the mirror looks every five seconds, as it did for every conversation before: while a conversation's
 * transcript has no watch (its folder not made yet), while the summaries database has none, while a conversation's
 * last sync failed, and while a live session owns a conversation, so the mirror takes the conversation up within five
 * seconds of its owner letting go. A host whose watches do not tell of writes inside a file gets the old clock whole.
 */

/** How often every conversation is synced, whatever the watches said. */
const FULL_PASS_MS = 300_000;
/** How long after a change to the summaries the mirror looks again, once the row it told of can be read. */
const SETTLE_LOOK_MS = 1000;
/** The mirror's old interval, kept wherever a watch cannot hold, so nothing is noticed later than before. */
const UNWATCHED_LOOK_MS = 5000;

function forget(state: WatchState, conversationId: string): void {
  state.watched.get(conversationId)?.close();
  state.watched.delete(conversationId);
  state.unwatched.delete(conversationId);
  state.attempts.delete(conversationId);
}

/** A watch of the conversation's transcript, or none where it cannot be made now. */
async function transcriptWatchOf(
  state: WatchState,
  conversationId: string,
  isCurrent: () => boolean,
): Promise<Closable | undefined> {
  try {
    return await state.edges.watchTranscript(conversationId, {
      onEvent: (): void => {
        // An owned conversation is its owner's to write; the mirror names it when the owner lets go.
        if (!state.owned.has(conversationId)) {
          state.changed.add(conversationId);
          state.wake();
        }
      },
      onError: (): void => {
        if (isCurrent()) {
          forget(state, conversationId);
          state.unwatched.add(conversationId);
          state.wake();
        }
      },
    });
  } catch (error: unknown) {
    state.deps.warn?.(`cannot watch ${conversationId}; looking every five seconds: ${String(error)}`);
    return undefined;
  }
}

/** Watches the conversation's transcript, the new watch open before an old one closes, so no write falls between. */
async function attach(state: WatchState, conversationId: string): Promise<void> {
  const attempt = (state.attempts.get(conversationId) ?? 0) + 1;
  state.attempts.set(conversationId, attempt);
  const isCurrent = (): boolean => state.attempts.get(conversationId) === attempt;
  const transcriptWatch = await transcriptWatchOf(state, conversationId, isCurrent);
  if (!isCurrent()) {
    transcriptWatch?.close();
    return;
  }
  state.watched.get(conversationId)?.close();
  state.watched.delete(conversationId);
  if (transcriptWatch === undefined) {
    state.unwatched.add(conversationId);
    return;
  }
  state.watched.set(conversationId, transcriptWatch);
  state.unwatched.delete(conversationId);
}

/** Watches the summaries when no watch holds; only the held watch's own end lets it go. */
async function watchSummaries(state: WatchState): Promise<void> {
  if (state.summaries !== undefined) {
    return;
  }
  let hasEnded = false;
  let made: Closable | undefined;
  try {
    made = await state.edges.watchSummaries({
      onEvent: (): void => {
        state.lookAgainAt = state.edges.now() + SETTLE_LOOK_MS;
        state.wake();
      },
      onError: (): void => {
        hasEnded = true;
        if (made !== undefined && state.summaries === made) {
          state.summaries = undefined;
          state.wake();
        }
      },
    });
  } catch (error: unknown) {
    state.deps.warn?.(`cannot watch agy's summaries; looking every five seconds: ${String(error)}`);
  }
  if (hasEnded) {
    made?.close();
    return;
  }
  state.summaries = made;
}

/** Watches what is not watched yet, and names the conversations this pass syncs, with those owners let go. */
async function namedBy(
  state: WatchState,
  conversations: readonly AgyConversationSummary[],
  owned: ReadonlySet<string>,
): Promise<{ readonly named: ReadonlySet<string>; readonly summaryNamed: number }> {
  await watchSummaries(state);
  const released = [...state.owned].filter((id: string): boolean => !owned.has(id));
  const named = new Set([...state.changed, ...state.unwatched, ...state.failed, ...released]);
  state.changed.clear();
  state.failed.clear();
  // A copy, so a caller that keeps its set and changes it does not change what this pass saw.
  state.owned = new Set(owned);
  let summaryNamed = 0;
  for (const { conversationId, title, stepCount } of conversations) {
    const seen = `${title}\u0000${stepCount}`;
    if (state.seen.get(conversationId) !== seen) {
      state.seen.set(conversationId, seen);
      named.add(conversationId);
      summaryNamed += 1;
    }
  }
  const toWatch = [...named].filter((id: string): boolean => !state.watched.has(id));
  await Promise.all(toWatch.map((id: string): Promise<void> => attach(state, id)));
  return { named, summaryNamed };
}

/** Forgets the conversations `agy` no longer lists, and their watches. */
function prune(state: WatchState, conversations: readonly AgyConversationSummary[]): void {
  const listed = new Set(conversations.map(({ conversationId }): string => conversationId));
  for (const id of [...state.seen.keys(), ...state.watched.keys(), ...state.unwatched]) {
    if (!listed.has(id)) {
      forget(state, id);
      state.seen.delete(id);
    }
  }
}

/** Syncs `only`, or every conversation; a failure is named again, and a watch that missed a write is made again. */
async function syncNamed(
  state: WatchState,
  pass: {
    readonly conversations: readonly AgyConversationSummary[];
    readonly owned: ReadonlySet<string>;
    readonly named: ReadonlySet<string>;
    readonly only: ReadonlySet<string> | undefined;
  },
): Promise<AgyMirrorStats> {
  const missedBy: string[] = [];
  const onOutcome = (id: string, outcome: ConversationOutcome): void => {
    if (outcome.hasFailed) {
      state.failed.add(id);
    } else if (outcome.appendedLines > 0 && !pass.named.has(id) && state.watched.has(id)) {
      missedBy.push(id);
    }
  };
  try {
    return await syncAgySessionsOnce(state.deps, { ...pass, onOutcome });
  } catch (error: unknown) {
    for (const id of pass.named) {
      state.failed.add(id);
    }
    throw error;
  } finally {
    await Promise.all(missedBy.map((id: string): Promise<void> => attach(state, id)));
  }
}

/**
 * The full pass: every conversation synced, those no longer listed forgotten, and the summaries watch made again when
 * it let a change go by that no pass since the last full one had seen.
 */
async function runFullPass(
  state: WatchState,
  pass: {
    readonly conversations: readonly AgyConversationSummary[];
    readonly owned: ReadonlySet<string>;
    readonly named: ReadonlySet<string>;
    readonly summaryNamed: number;
    readonly startedAt: number;
  },
): Promise<AgyMirrorStats> {
  const isFirst = !state.hasRunFullPass;
  state.hasRunFullPass = true;
  state.nextFullAt = pass.startedAt + FULL_PASS_MS;
  if (!isFirst && pass.summaryNamed > 0) {
    // The new watch opens before the old one closes, so no write falls between them.
    const silent = state.summaries;
    state.summaries = undefined;
    await watchSummaries(state);
    silent?.close();
  }
  prune(state, pass.conversations);
  try {
    return await syncNamed(state, { ...pass, only: undefined });
  } catch (error: unknown) {
    // The full pass is owed still, and the next pass is it.
    state.nextFullAt = undefined;
    throw error;
  }
}

async function runWatchedPass(state: WatchState): Promise<AgyMirrorStats | undefined> {
  const startedAt = state.edges.now();
  const [conversations, owned] = await Promise.all([
    state.deps.listConversations(),
    state.deps.activeOwnedSessionIds(),
  ]);
  // Watches go on before the pass reads, so nothing written while it reads goes unseen.
  const { named, summaryNamed } = await namedBy(state, conversations, owned);
  if (state.lookAgainAt !== undefined && startedAt >= state.lookAgainAt) {
    state.lookAgainAt = undefined;
  }
  if (state.nextFullAt === undefined || startedAt >= state.nextFullAt) {
    return await runFullPass(state, { conversations, owned, named, summaryNamed, startedAt });
  }
  const only = new Set([...named].filter((id: string): boolean => !owned.has(id)));
  if (only.size === 0) {
    return undefined;
  }
  return await syncNamed(state, { conversations, owned, named, only });
}

/** Whether something the mirror needs to see has no watch, so it looks on the old clock. */
function isLooking(state: WatchState): boolean {
  return (
    state.unwatched.size > 0 || state.failed.size > 0 || state.owned.size > 0 || state.summaries === undefined
  );
}

function sleepMsOf(state: WatchState): number {
  if (!state.edges.canSeeWrites || state.hasFailedPass) {
    return UNWATCHED_LOOK_MS;
  }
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
    attempts: new Map(),
    unwatched: new Set(),
    changed: new Set(),
    failed: new Set(),
    seen: new Map(),
    owned: new Set(),
    summaries: undefined,
    nextFullAt: undefined,
    lookAgainAt: undefined,
    hasFailedPass: false,
    hasRunFullPass: false,
  };
  return {
    runPass: async (): Promise<AgyMirrorStats | undefined> => {
      if (!edges.canSeeWrites) {
        return await syncAgySessionsOnce(deps);
      }
      state.hasFailedPass = true;
      const stats = await runWatchedPass(state);
      state.hasFailedPass = false;
      return stats;
    },
    sleepMs: (): number => sleepMsOf(state),
    close: (): void => {
      state.summaries?.close();
      for (const id of [...state.watched.keys()]) {
        forget(state, id);
      }
    },
  };
}

export { createMirrorWatch, FULL_PASS_MS, SETTLE_LOOK_MS, UNWATCHED_LOOK_MS };
