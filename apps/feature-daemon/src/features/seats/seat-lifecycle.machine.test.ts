import { describe, expect, test } from "bun:test";
import { bareKillRows } from "./_seat-lifecycle-bare-kill-rows.ts";
import { guardRows } from "./_seat-lifecycle-guard-rows.ts";
import { killRows } from "./_seat-lifecycle-kill-rows.ts";
import { replacedRows } from "./_seat-lifecycle-replaced-rows.ts";
import {
  absent,
  adopted,
  awaiting,
  CLEAN_EXIT,
  exited,
  killing,
  liveScoped,
  type Row,
  rejection,
  removed,
  SCOPE,
  STOPPED,
  settled,
  spawning,
  spawnRequested,
  stuck,
} from "./_seat-lifecycle-states.ts";
import { tableRows } from "./_seat-lifecycle-table-rows.ts";
import type { SeatEffect, SeatLifecycleEvent, SeatState } from "./seat.types.ts";
import { transitionSeat } from "./seat-lifecycle.machine.ts";

// Every state rejects what does not apply to it, and keeps its state.
const rejectionRows: readonly Row[] = [
  rejection(liveScoped, spawnRequested({ isCapacityOpen: true, isProviderTrusted: true })),
  rejection(stuck, spawnRequested({ isCapacityOpen: true, isProviderTrusted: true })),
  rejection(removed, spawnRequested({ isCapacityOpen: true, isProviderTrusted: true })),
  rejection(absent, { kind: "killRequested" }),
  rejection(spawning, { kind: "killRequested" }),
  rejection(liveScoped, STOPPED),
  rejection(killing({ scope: SCOPE, attempts: 1, isConfirmed: false }), { kind: "killRequested" }),
  rejection(killing({ scope: SCOPE, attempts: 1, isConfirmed: true }), STOPPED),
  rejection(awaiting({ exit: CLEAN_EXIT, deferredStamp: "natural", attempts: 1 }), exited(CLEAN_EXIT)),
  rejection(settled, STOPPED),
  rejection(stuck, { kind: "killRequested" }),
  rejection(stuck, { kind: "leaderReplaced", pid: 4243 }),
  rejection(stuck, { kind: "reaped" }),
  rejection(removed, { kind: "reaped" }),
  // Only a name nothing holds is adopted: a seat this daemon spawned or still holds keeps its own generation.
  rejection(spawning, adopted(SCOPE)),
  rejection(liveScoped, adopted(SCOPE)),
  rejection(settled, adopted(SCOPE)),
];

describe("seat lifecycle machine", () => {
  for (const row of [
    ...tableRows,
    ...guardRows,
    ...killRows,
    ...bareKillRows,
    ...replacedRows,
    ...rejectionRows,
  ]) {
    test(`${row.name}`, () => {
      expect(transitionSeat(row.from, row.event)).toEqual({ state: row.to, effects: row.effects });
    });
  }

  test("a scoped seat that exits, fails four stops and then stops publishes Exit exactly once", () => {
    const events: readonly SeatLifecycleEvent[] = [
      exited(CLEAN_EXIT),
      { kind: "scopeStopFailed", reason: "a" },
      { kind: "scopeStopFailed", reason: "b" },
      { kind: "scopeStopFailed", reason: "c" },
      { kind: "scopeStopFailed", reason: "d" },
      STOPPED,
      STOPPED,
      { kind: "reaped" },
    ];
    let state: SeatState = liveScoped;
    const effects: SeatEffect[] = [];
    for (const event of events) {
      const { state: nextState, effects: nextEffects } = transitionSeat(state, event);
      state = nextState;
      effects.push(...nextEffects);
    }
    expect(state).toEqual(removed);
    expect(effects.filter((effect) => effect.kind === "publishExit")).toHaveLength(1);
  });

  test("a scoped seat that goes stuck after five failed stops and later hears scopeStopped frees its name without publishing Exit twice", () => {
    const events: readonly SeatLifecycleEvent[] = [
      exited(CLEAN_EXIT),
      { kind: "scopeStopFailed", reason: "a" },
      { kind: "scopeStopFailed", reason: "b" },
      { kind: "scopeStopFailed", reason: "c" },
      { kind: "scopeStopFailed", reason: "d" },
      { kind: "scopeStopFailed", reason: "e" },
      STOPPED,
    ];
    let state: SeatState = liveScoped;
    const effects: SeatEffect[] = [];
    for (const event of events) {
      const { state: nextState, effects: nextEffects } = transitionSeat(state, event);
      state = nextState;
      effects.push(...nextEffects);
    }
    expect(state).toEqual(removed);
    expect(effects.filter((effect) => effect.kind === "publishExit")).toHaveLength(1);
    expect(effects.filter((effect) => effect.kind === "stampEpisode")).toHaveLength(1);
    expect(effects.at(-1)).toEqual({ kind: "freeName" });
  });
});
