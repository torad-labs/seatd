import type { PipeTarget } from "#kernel/pipe-target.ts";
import type { PipeTargetLookup, PipeTargetSnapshot } from "./seat-pipe-input.types.ts";
import type { TargetState } from "./seat-pipe-targets.policy.ts";

/*
 * The target book's view functions and initial state: what callers see of the current target, what an earlier
 * replacement generation resolves to, and a fresh book for a new token.
 */

function newTargetState(token: string): TargetState {
  return {
    token,
    generation: 0,
    conversationSince: 0,
    freshGeneration: undefined,
    hasReplaced: false,
    isReplacing: false,
    isAwaitingFresh: false,
    isAwaitingBefore: false,
    pendingSince: undefined,
    lastTarget: undefined,
    hasRestorable: false,
    restorableTarget: undefined,
    retired: new Set(),
    freshTargets: new Map(),
  };
}
function lookupIn(state: TargetState | undefined, generation: number): PipeTargetLookup {
  if (state === undefined) {
    if (generation === 0) {
      return { kind: "target", target: undefined, generation };
    }
    return { kind: "waiting" };
  }
  if (generation < state.generation && generation >= state.conversationSince) {
    return lookupIn(state, state.generation);
  }
  if (generation < state.generation && state.isReplacing) {
    // A clear that cannot start its program goes back to the conversation, and only the end of the replacement says so.
    return { kind: "waiting" };
  }
  const fresh = state.freshTargets.get(generation);
  if (fresh !== undefined) {
    return { kind: "target", target: fresh, generation };
  }
  if (generation > state.generation) {
    return { kind: "waiting" };
  }
  if (generation === state.generation) {
    if (state.isAwaitingFresh) {
      return { kind: "waiting" };
    }
    return { kind: "target", target: state.lastTarget, generation };
  }
  return { kind: "gone" };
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

function pendingSinceIn(state: TargetState | undefined): number | undefined {
  if (state === undefined || !state.isAwaitingFresh) {
    return undefined;
  }
  return state.pendingSince;
}

export { isPendingIn, lookupIn, newTargetState, pendingSinceIn, snapshotIn, targetOfIn };
