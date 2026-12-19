import type { PipeTarget } from "#kernel/pipe-target.ts";
import type { PipeTargetLookup, PipeTargetSnapshot } from "./seat-pipe-input.types.ts";

/*
 * Which child of a pipe seat's running program a line belongs to, and which replacement generation an ask came from.
 * A replacement retires the target before it, and no line is pinned until a fresh target asks. An ask from an earlier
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
  freshGeneration: number | undefined;
  hasReplaced: boolean;
  isReplacing: boolean;
  isAwaitingFresh: boolean;
  isAwaitingBefore: boolean;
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
function acceptFresh(state: TargetState, target: PipeTarget | undefined): void {
  state.lastTarget = target;
  state.isAwaitingFresh = false;
  state.isAwaitingBefore = false;
  state.freshGeneration = state.generation;
  clearRestorable(state);
  if (target === undefined) {
    state.freshTargets.delete(state.generation);
  } else {
    state.freshTargets.set(state.generation, target);
  }
}
function markReplacing(state: TargetState, hasFresh: boolean): void {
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
}
function recordTarget(state: TargetState, ask: TargetAsk, key: string | undefined): "fresh" | "stale" {
  if (key !== undefined) {
    if (state.retired.has(key)) {
      return "stale";
    }
    acceptFresh(state, targetOfAsk(ask));
    return "fresh";
  }
  if (state.isAwaitingFresh && state.isReplacing) {
    return "fresh";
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
function recordGenerated(state: TargetState, ask: TargetAsk, key: string | undefined): "fresh" | "stale" {
  const { replacement } = ask;
  if (replacement === undefined) {
    return recordLegacy(state, ask, key);
  }
  if (replacement < state.generation) {
    return "stale";
  }
  if (replacement > state.generation) {
    const hasFresh = state.freshGeneration === state.generation;
    state.generation = replacement;
    markReplacing(state, hasFresh);
  }
  return recordTarget(state, ask, key);
}
function newTargetState(token: string): TargetState {
  return {
    token,
    generation: 0,
    freshGeneration: undefined,
    hasReplaced: false,
    isReplacing: false,
    isAwaitingFresh: false,
    isAwaitingBefore: false,
    lastTarget: undefined,
    hasRestorable: false,
    restorableTarget: undefined,
    retired: new Set(),
    freshTargets: new Map(),
  };
}
function endGenerated(state: TargetState, replacement: number): void {
  if (replacement < state.generation) {
    return;
  }
  const hasFresh = state.freshGeneration === state.generation;
  if (replacement > state.generation) {
    state.generation = replacement;
    markReplacing(state, hasFresh);
    state.isReplacing = false;
    clearRestorable(state);
    state.isAwaitingBefore = true;
    return;
  }
  state.isReplacing = false;
  if (state.freshGeneration === state.generation && state.freshGeneration !== undefined) {
    clearRestorable(state);
    state.isAwaitingBefore = false;
    return;
  }
  clearRestorable(state);
  retire(state, state.lastTarget);
  state.freshTargets.delete(state.generation);
  state.freshGeneration = undefined;
  state.hasReplaced = true;
  state.isAwaitingFresh = true;
  state.isAwaitingBefore = true;
}
function endLegacy(state: TargetState): void {
  if (state.isReplacing) {
    state.isReplacing = false;
    if (state.freshGeneration === state.generation && state.freshGeneration !== undefined) {
      clearRestorable(state);
      state.isAwaitingBefore = false;
      return;
    }
  }
  clearRestorable(state);
  retire(state, state.lastTarget);
  state.freshTargets.delete(state.generation);
  state.freshGeneration = undefined;
  state.hasReplaced = true;
  state.isReplacing = false;
  state.isAwaitingFresh = true;
  state.isAwaitingBefore = true;
}
function beganIn(state: TargetState, replacement: number | undefined): void {
  const hasFresh = state.freshGeneration === state.generation;
  if (replacement === undefined) {
    state.generation += 1;
    markReplacing(state, hasFresh);
    return;
  }
  if (replacement < state.generation) {
    return;
  }
  if (replacement === state.generation && (state.isReplacing || state.freshGeneration === state.generation)) {
    return;
  }
  state.generation = replacement;
  markReplacing(state, hasFresh);
}
function clearedIn(state: TargetState): void {
  state.isReplacing = false;
  if (state.freshGeneration === state.generation && state.freshGeneration !== undefined) {
    clearRestorable(state);
    state.isAwaitingBefore = false;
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
  } else {
    state.isAwaitingFresh = state.isAwaitingBefore;
  }
  clearRestorable(state);
  state.isAwaitingBefore = false;
}
function lookupIn(state: TargetState | undefined, generation: number): PipeTargetLookup {
  if (state === undefined) {
    if (generation === 0) {
      return { kind: "target", target: undefined };
    }
    return { kind: "waiting" };
  }
  const fresh = state.freshTargets.get(generation);
  if (fresh !== undefined) {
    return { kind: "target", target: fresh };
  }
  if (generation > state.generation) {
    return { kind: "waiting" };
  }
  if (generation === state.generation) {
    if (state.isAwaitingFresh) {
      return { kind: "waiting" };
    }
    return { kind: "target", target: state.lastTarget };
  }
  return { kind: "gone" };
}
function recordAskIn(state: TargetState, ask: TargetAsk): "fresh" | "stale" {
  return recordGenerated(state, ask, keyOf(targetOfAsk(ask)));
}
function targetOfIn(state: TargetState | undefined): PipeTarget | undefined {
  if (state === undefined || state.isAwaitingFresh) {
    return undefined;
  }
  return state.lastTarget;
}
function snapshotIn(state: TargetState | undefined): PipeTargetSnapshot {
  if (state === undefined) {
    return { target: undefined, generation: 0, isPending: false };
  }
  let target = state.lastTarget;
  if (state.isAwaitingFresh) {
    target = undefined;
  }
  return { target, generation: state.generation, isPending: state.isAwaitingFresh };
}
function isPendingIn(state: TargetState | undefined): boolean {
  return state?.isAwaitingFresh === true;
}
function beganReplaceIn(state: TargetState, replacement: number | undefined): void {
  beganIn(state, replacement);
}
function endedReplaceIn(state: TargetState, replacement: number | undefined): void {
  if (replacement === undefined) {
    endLegacy(state);
    return;
  }
  endGenerated(state, replacement);
}
const clearedReplaceIn = (state: TargetState): void => clearedIn(state);

export type { TargetAsk, TargetState };
export {
  beganReplaceIn,
  clearedReplaceIn,
  endedReplaceIn,
  isPendingIn,
  lookupIn,
  newTargetState,
  recordAskIn,
  snapshotIn,
  targetOfIn,
};
