import type { PipeTarget } from "#kernel/pipe-target.ts";
import type { PipeTargetLookup, PipeTargetSnapshot } from "./seat-pipe-input.types.ts";
import type { TargetState } from "./seat-pipe-targets.policy.ts";

/*
 * What the target book tells callers about the current target and what an earlier replacement generation resolves to:
 * a fresh target, a pending one still awaited, or a generation that was replaced before naming a child.
 */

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

export { isPendingIn, lookupIn, snapshotIn, targetOfIn };
