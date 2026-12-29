import type { PipeTarget } from "#kernel/pipe-target.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  BeginningOptions,
  EndedOptions,
  PipeTargetLookup,
  PipeTargetSnapshot,
  TargetLookupOptions,
} from "./seat-pipe-input.types.ts";
import type { TargetAsk, TargetState } from "./seat-pipe-targets.policy.ts";
import {
  adoptedReplaceIn,
  beganReplaceIn,
  clearedReplaceIn,
  endedReplaceIn,
  recordAskIn,
} from "./seat-pipe-targets.policy.ts";
import {
  isPendingIn,
  lookupIn,
  newTargetState,
  pendingSinceIn,
  snapshotIn,
  targetOfIn,
} from "./seat-pipe-targets-view.policy.ts";

interface TargetBook {
  recordAsk(seat: SeatName, ask: TargetAsk): "fresh" | "stale";
  targetOf(seat: SeatName, token: string | undefined): PipeTarget | undefined;
  snapshot(seat: SeatName, token: string | undefined): PipeTargetSnapshot;
  lookup(seat: SeatName, token: string | undefined, options: TargetLookupOptions): PipeTargetLookup;
  isPending(seat: SeatName, token: string | undefined): boolean;
  pendingSince(seat: SeatName, token: string | undefined): number | undefined;
  adoptedReplace(seat: SeatName, token: string, options: EndedOptions): void;
  beganReplace(seat: SeatName, token: string, options: BeginningOptions): void;
  endedReplace(seat: SeatName, token: string, options: EndedOptions): void;
  clearedReplace(seat: SeatName, token: string): void;
  /** Lets go of what the process under `token` said, once it has ended. */
  forget(seat: SeatName, token: string): void;
}

function createTargetBook(now: () => number): TargetBook {
  const states = new Map<SeatName, TargetState>();
  const stateFor = (seat: SeatName, token: string): TargetState => {
    let state = states.get(seat);
    if (state?.token !== token) {
      state = newTargetState(token);
      states.set(seat, state);
    }
    return state;
  };
  const stateOf = (seat: SeatName, token: string | undefined): TargetState | undefined => {
    const state = states.get(seat);
    if (state?.token !== token) {
      return undefined;
    }
    return state;
  };
  return {
    recordAsk: (seat: SeatName, ask: TargetAsk): "fresh" | "stale" =>
      recordAskIn(stateFor(seat, ask.token), ask, now()),
    targetOf: (seat: SeatName, token: string | undefined): PipeTarget | undefined =>
      targetOfIn(stateOf(seat, token)),
    snapshot: (seat: SeatName, token: string | undefined): PipeTargetSnapshot =>
      snapshotIn(stateOf(seat, token)),
    lookup: (seat: SeatName, token: string | undefined, options: TargetLookupOptions): PipeTargetLookup =>
      lookupIn(stateOf(seat, token), options.generation),
    isPending: (seat: SeatName, token: string | undefined): boolean => isPendingIn(stateOf(seat, token)),
    pendingSince: (seat: SeatName, token: string | undefined): number | undefined =>
      pendingSinceIn(stateOf(seat, token)),
    adoptedReplace: (seat: SeatName, token: string, options: EndedOptions): void =>
      adoptedReplaceIn(stateFor(seat, token), options, now()),
    beganReplace: (seat: SeatName, token: string, options: BeginningOptions): void =>
      beganReplaceIn(stateFor(seat, token), options, now()),
    endedReplace: (seat: SeatName, token: string, options: EndedOptions): void =>
      endedReplaceIn(stateFor(seat, token), options, now()),
    clearedReplace: (seat: SeatName, token: string): void => {
      const state = stateOf(seat, token);
      if (state !== undefined) {
        clearedReplaceIn(state);
      }
    },
    forget: (seat: SeatName, token: string): void => {
      if (stateOf(seat, token) !== undefined) {
        states.delete(seat);
      }
    },
  };
}

export type { TargetBook };
export { createTargetBook };
