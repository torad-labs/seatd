import type { PipeTarget } from "#kernel/pipe-target.ts";
import type { EndedOptions } from "./seat-pipe-input.types.ts";

/*
 * Which child of a pipe seat's running program a line belongs to, and which replacement generation an ask came from.
 * A replacement retires the target before it, and no line is pinned until a fresh target asks. What was sent to an
 * earlier generation may go to a later one only when the launcher said each replacement between them kept the
 * conversation, or since when the one that runs has gone on. An ask from an earlier
 * generation cannot restore its old target, even when it arrives after the replacement's reports.
 */

interface TargetAsk {
  readonly token: string;
  readonly childId?: string | undefined;
  readonly cancelScope?: string | undefined;
  readonly replacement?: number | undefined;
}
interface TargetState {
  readonly token: string;
  generation: number;
  /** The first generation of the conversation that runs now: what was sent to it or a later one is for this program. */
  conversationSince: number;
  freshGeneration: number | undefined;
  hasReplaced: boolean;
  isReplacing: boolean;
  isAwaitingFresh: boolean;
  isAwaitingBefore: boolean;
  pendingSince: number | undefined;
  lastTarget: PipeTarget | undefined;
  hasRestorable: boolean;
  restorableTarget: PipeTarget | undefined;
  readonly retired: Set<string>;
  readonly freshTargets: Map<number, PipeTarget>;
}
function targetOfAsk(ask: TargetAsk): PipeTarget | undefined {
  if (ask.childId === undefined && ask.cancelScope === undefined) {
    return undefined;
  }
  return { childId: ask.childId, cancelScope: ask.cancelScope };
}
function keyOf(target: PipeTarget | undefined): string | undefined {
  if (target === undefined || (target.childId === undefined && target.cancelScope === undefined)) {
    return undefined;
  }
  return `${target.childId ?? ""}\u0000${target.cancelScope ?? ""}`;
}
function retire(state: TargetState, target: PipeTarget | undefined): void {
  const key = keyOf(target);
  if (key !== undefined) {
    state.retired.add(key);
  }
}
function clearRestorable(state: TargetState): void {
  state.hasRestorable = false;
  state.restorableTarget = undefined;
}
/** Moves to a generation, whose conversation began there unless the launcher says it began before. */
function startConversationAt(state: TargetState, generation: number, since = generation): void {
  state.generation = generation;
  state.conversationSince = since;
}
function acceptFresh(state: TargetState, target: PipeTarget | undefined): void {
  state.lastTarget = target;
  state.isAwaitingFresh = false;
  state.isAwaitingBefore = false;
  state.pendingSince = undefined;
  state.freshGeneration = state.generation;
  clearRestorable(state);
  if (target === undefined) {
    state.freshTargets.delete(state.generation);
  } else {
    state.freshTargets.set(state.generation, target);
  }
}
function markReplacing(state: TargetState, hasFresh: boolean, now: number): void {
  state.hasRestorable = hasFresh;
  state.restorableTarget = undefined;
  if (hasFresh) {
    state.restorableTarget = state.lastTarget;
  }
  state.isAwaitingBefore = state.isAwaitingFresh;
  retire(state, state.lastTarget);
  state.freshTargets.delete(state.generation);
  state.freshGeneration = undefined;
  state.hasReplaced = true;
  state.isReplacing = true;
  state.isAwaitingFresh = true;
  state.pendingSince = now;
}
function recordTarget(state: TargetState, ask: TargetAsk, key: string | undefined): "fresh" | "stale" {
  if (key !== undefined) {
    if (state.retired.has(key)) {
      return "stale";
    }
    acceptFresh(state, targetOfAsk(ask));
    return "fresh";
  }
  if (state.isAwaitingFresh) {
    if (state.isReplacing) {
      return "fresh";
    }
    return "stale";
  }
  acceptFresh(state, undefined);
  return "fresh";
}
function recordLegacy(state: TargetState, ask: TargetAsk, key: string | undefined): "fresh" | "stale" {
  if (!state.hasReplaced) {
    acceptFresh(state, targetOfAsk(ask));
    return "fresh";
  }
  if (key !== undefined) {
    if (!state.retired.has(key)) {
      acceptFresh(state, targetOfAsk(ask));
      return "fresh";
    }
    if (state.isReplacing) {
      return "fresh";
    }
    return "stale";
  }
  if (state.isAwaitingFresh && state.isReplacing) {
    return "fresh";
  }
  acceptFresh(state, undefined);
  return "fresh";
}
function recordGenerated(
  state: TargetState,
  ask: TargetAsk,
  key: string | undefined,
  now: number,
): "fresh" | "stale" {
  const { replacement } = ask;
  if (replacement === undefined) {
    return recordLegacy(state, ask, key);
  }
  if (replacement < state.generation) {
    return "stale";
  }
  if (replacement > state.generation) {
    const hasFresh = state.freshGeneration === state.generation;
    startConversationAt(state, replacement);
    markReplacing(state, hasFresh, now);
  }
  return recordTarget(state, ask, key);
}
/** The program that ended says no more: its target is retired, and the next program's awaited. */
function retireCurrent(state: TargetState, now: number): void {
  clearRestorable(state);
  retire(state, state.lastTarget);
  state.freshTargets.delete(state.generation);
  state.freshGeneration = undefined;
  state.hasReplaced = true;
  state.isReplacing = false;
  state.isAwaitingFresh = true;
  state.isAwaitingBefore = true;
  state.pendingSince = now;
}
function endGenerated(
  state: TargetState,
  ended: { readonly replacement: number; readonly conversationSince?: number | undefined },
  now: number,
): void {
  const { replacement, conversationSince } = ended;
  if (replacement < state.generation) {
    return;
  }
  const hasFresh = state.freshGeneration === state.generation;
  if (replacement > state.generation) {
    startConversationAt(state, replacement, conversationSince);
    markReplacing(state, hasFresh, now);
    state.isReplacing = false;
    clearRestorable(state);
    state.isAwaitingBefore = true;
    return;
  }
  state.conversationSince = conversationSince ?? state.conversationSince;
  state.isReplacing = false;
  if (state.freshGeneration === state.generation && state.freshGeneration !== undefined) {
    clearRestorable(state);
    state.isAwaitingBefore = false;
    state.pendingSince = undefined;
    return;
  }
  retireCurrent(state, now);
}
function endLegacy(state: TargetState, now: number): void {
  if (state.isReplacing) {
    state.isReplacing = false;
    if (state.freshGeneration === state.generation && state.freshGeneration !== undefined) {
      clearRestorable(state);
      state.isAwaitingBefore = false;
      return;
    }
  }
  retireCurrent(state, now);
}
function beganIn(
  state: TargetState,
  began: { readonly replacement?: number | undefined; readonly keepsConversation?: boolean | undefined },
  now: number,
): void {
  const { replacement, keepsConversation } = began;
  const hasFresh = state.freshGeneration === state.generation;
  if (replacement === undefined) {
    startConversationAt(state, state.generation + 1);
    markReplacing(state, hasFresh, now);
    return;
  }
  if (replacement < state.generation) {
    return;
  }
  if (replacement === state.generation && (state.isReplacing || state.freshGeneration === state.generation)) {
    return;
  }
  if (keepsConversation === true) {
    state.generation = replacement;
  } else {
    startConversationAt(state, replacement);
  }
  markReplacing(state, hasFresh, now);
}
function clearedIn(state: TargetState): void {
  state.isReplacing = false;
  if (state.freshGeneration === state.generation && state.freshGeneration !== undefined) {
    clearRestorable(state);
    state.isAwaitingBefore = false;
    state.pendingSince = undefined;
    return;
  }
  if (state.hasRestorable) {
    const target = state.restorableTarget;
    state.lastTarget = target;
    state.isAwaitingFresh = false;
    state.freshGeneration = state.generation;
    const key = keyOf(target);
    if (key !== undefined) {
      state.retired.delete(key);
    }
    if (target === undefined) {
      state.freshTargets.delete(state.generation);
    } else {
      state.freshTargets.set(state.generation, target);
    }
    state.pendingSince = undefined;
  } else {
    state.isAwaitingFresh = state.isAwaitingBefore;
    if (!state.isAwaitingFresh) {
      state.pendingSince = undefined;
    }
  }
  clearRestorable(state);
  state.isAwaitingBefore = false;
}
function recordAskIn(state: TargetState, ask: TargetAsk, now: number): "fresh" | "stale" {
  return recordGenerated(state, ask, keyOf(targetOfAsk(ask)), now);
}
function adoptIn(state: TargetState, adopted: EndedOptions, now: number): void {
  const { replacement, conversationSince } = adopted;
  if (replacement !== undefined && replacement < state.generation) {
    return;
  }
  if (
    replacement !== undefined &&
    replacement === state.generation &&
    state.freshGeneration === state.generation
  ) {
    state.conversationSince = conversationSince ?? state.conversationSince;
    state.isReplacing = false;
    state.hasReplaced = true;
    state.isAwaitingBefore = false;
    state.isAwaitingFresh = false;
    state.pendingSince = undefined;
    clearRestorable(state);
    return;
  }
  startConversationAt(state, replacement ?? state.generation, conversationSince);
  retire(state, state.lastTarget);
  state.lastTarget = undefined;
  state.freshTargets.clear();
  state.freshGeneration = undefined;
  state.hasReplaced = true;
  state.isReplacing = false;
  state.isAwaitingFresh = true;
  state.isAwaitingBefore = true;
  state.pendingSince = now;
  clearRestorable(state);
}
function endedReplaceIn(state: TargetState, ended: EndedOptions, now: number): void {
  const { replacement, conversationSince } = ended;
  if (replacement === undefined) {
    endLegacy(state, now);
    return;
  }
  endGenerated(state, { replacement, conversationSince }, now);
}

export type { TargetAsk, TargetState };
export {
  adoptIn as adoptedReplaceIn,
  beganIn as beganReplaceIn,
  clearedIn as clearedReplaceIn,
  endedReplaceIn,
  recordAskIn,
};
