import type { PipeTarget } from "#kernel/pipe-target.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  PipeTargetLookup,
  PipeTargetSnapshot,
  ReplacementOptions,
  TargetLookupOptions,
} from "./seat-pipe-input.types.ts";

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
  lastTarget: PipeTarget | undefined;
  readonly retired: Set<string>;
  readonly freshTargets: Map<number, PipeTarget>;
}
interface TargetBook {
  recordAsk(seat: SeatName, ask: TargetAsk): "fresh" | "stale";
  targetOf(seat: SeatName, token: string | undefined): PipeTarget | undefined;
  snapshot(seat: SeatName, token: string | undefined): PipeTargetSnapshot;
  lookup(
    seat: SeatName,
    token: string | undefined,
    options: { readonly generation: number },
  ): PipeTargetLookup;
  isPending(seat: SeatName, token: string | undefined): boolean;
  beganReplace(seat: SeatName, token: string, options: { readonly replacement?: number | undefined }): void;
  endedReplace(seat: SeatName, token: string, options: { readonly replacement?: number | undefined }): void;
  clearedReplace(seat: SeatName, token: string): void;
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
function acceptFresh(state: TargetState, target: PipeTarget | undefined): void {
  state.lastTarget = target;
  state.isAwaitingFresh = false;
  state.freshGeneration = state.generation;
  if (target !== undefined) {
    state.freshTargets.set(state.generation, target);
  }
}
function markReplacing(state: TargetState): void {
  retire(state, state.lastTarget);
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
  if (!state.isAwaitingFresh) {
    acceptFresh(state, undefined);
  }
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
  if (state.isAwaitingFresh) {
    if (state.isReplacing) {
      return "fresh";
    }
    return "stale";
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
    state.generation = replacement;
    markReplacing(state);
  }
  return recordTarget(state, ask, key);
}
function stateFor(states: Map<SeatName, TargetState>, seat: SeatName, token: string): TargetState {
  const found = states.get(seat);
  if (found !== undefined && found.token === token) {
    return found;
  }
  const created: TargetState = {
    token,
    generation: 0,
    freshGeneration: undefined,
    hasReplaced: false,
    isReplacing: false,
    isAwaitingFresh: false,
    lastTarget: undefined,
    retired: new Set(),
    freshTargets: new Map(),
  };
  states.set(seat, created);
  return created;
}
function endGenerated(state: TargetState, replacement: number): void {
  if (replacement < state.generation) {
    return;
  }
  if (replacement > state.generation) {
    state.generation = replacement;
    markReplacing(state);
    state.isReplacing = false;
    return;
  }
  if (state.freshGeneration === state.generation && state.freshGeneration !== undefined) {
    state.isReplacing = false;
    return;
  }
  state.isReplacing = false;
  retire(state, state.lastTarget);
  state.hasReplaced = true;
  state.isAwaitingFresh = true;
  state.freshGeneration = undefined;
}
function endLegacy(state: TargetState): void {
  if (!state.isReplacing && state.hasReplaced && state.freshGeneration === state.generation) {
    return;
  }
  if (
    state.hasReplaced &&
    state.freshGeneration === state.generation &&
    state.freshGeneration !== undefined
  ) {
    state.isReplacing = false;
    return;
  }
  state.isReplacing = false;
  if (!state.hasReplaced) {
    state.generation += 1;
    state.freshGeneration = undefined;
  }
  retire(state, state.lastTarget);
  state.hasReplaced = true;
  state.isAwaitingFresh = true;
}
function beganIn(state: TargetState, replacement: number | undefined): void {
  if (replacement === undefined) {
    state.generation += 1;
    markReplacing(state);
    return;
  }
  if (replacement < state.generation) {
    return;
  }
  if (replacement === state.generation && (state.isReplacing || state.freshGeneration === state.generation)) {
    return;
  }
  state.generation = replacement;
  markReplacing(state);
}
function clearedIn(state: TargetState): void {
  state.isReplacing = false;
  state.isAwaitingFresh = false;
  const target = state.lastTarget;
  if (target !== undefined) {
    const key = keyOf(target);
    if (key !== undefined) {
      state.retired.delete(key);
    }
    state.freshTargets.set(state.generation, target);
  }
}
function lookupIn(state: TargetState | undefined, generation: number): PipeTargetLookup {
  if (state === undefined) {
    return { kind: "gone" };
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
function endedIn(
  states: Map<SeatName, TargetState>,
  seat: SeatName,
  token: string,
  options: ReplacementOptions,
): void {
  const state = stateFor(states, seat, token);
  if (options.replacement === undefined) {
    endLegacy(state);
    return;
  }
  endGenerated(state, options.replacement);
}
function createTargetBook(): TargetBook {
  const states = new Map<SeatName, TargetState>();
  const stateOf = (seat: SeatName, token: string | undefined): TargetState | undefined => {
    const state = states.get(seat);
    if (state?.token !== token) {
      return undefined;
    }
    return state;
  };
  return {
    recordAsk: (seat: SeatName, ask: TargetAsk): "fresh" | "stale" =>
      recordGenerated(stateFor(states, seat, ask.token), ask, keyOf(targetOfAsk(ask))),
    targetOf: (seat: SeatName, token: string | undefined): PipeTarget | undefined => {
      const state = stateOf(seat, token);
      if (state === undefined || state.isAwaitingFresh) {
        return undefined;
      }
      return state.lastTarget;
    },
    snapshot: (seat: SeatName, token: string | undefined): PipeTargetSnapshot => {
      const state = stateOf(seat, token);
      if (state === undefined) {
        return { target: undefined, generation: 0, isPending: false };
      }
      let target = state.lastTarget;
      if (state.isAwaitingFresh) {
        target = undefined;
      }
      return { target, generation: state.generation, isPending: state.isAwaitingFresh };
    },
    lookup: (seat: SeatName, token: string | undefined, options: TargetLookupOptions): PipeTargetLookup =>
      lookupIn(stateOf(seat, token), options.generation),
    isPending: (seat: SeatName, token: string | undefined): boolean =>
      stateOf(seat, token)?.isAwaitingFresh === true,
    beganReplace: (seat: SeatName, token: string, options: ReplacementOptions): void =>
      beganIn(stateFor(states, seat, token), options.replacement),
    endedReplace: (seat: SeatName, token: string, options: ReplacementOptions): void =>
      endedIn(states, seat, token, options),
    clearedReplace: (seat: SeatName, token: string): void => {
      const state = stateOf(seat, token);
      if (state !== undefined) {
        clearedIn(state);
      }
    },
  };
}

export type { TargetBook };
export { createTargetBook };
