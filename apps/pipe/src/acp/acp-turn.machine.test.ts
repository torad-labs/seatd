import { expect, test } from "bun:test";
import { type TurnEvent, type TurnPhase, turnPhaseAfter, turnPhaseOf } from "./acp-turn.machine.ts";

/*
 * The turn's transition table is this test's table: each phase, each event, and the phase it leads to. A turn the
 * person's prompt opened runs until `agy` replies or answers, finalizes until Desktop is told it ended, and is idle
 * after; Stop, failure and abort end it from anywhere. A lost `agy` leaves a running turn to be begun again on the new
 * one, and one already finalizing keeps finalizing.
 */

test.each<[TurnPhase, TurnEvent, TurnPhase]>([
  ["idle", "began", "running"],
  ["idle", "replied", "idle"],
  // A turn whose `agy` was lost and not opened again (it was stopped) still writes its end.
  ["idle", "answered", "finalizing"],
  ["idle", "told-ended", "idle"],
  ["idle", "lost", "idle"],
  ["idle", "ended", "idle"],
  ["running", "began", "running"],
  ["running", "replied", "finalizing"],
  ["running", "answered", "finalizing"],
  ["running", "told-ended", "running"],
  ["running", "lost", "idle"],
  ["running", "ended", "idle"],
  ["finalizing", "began", "running"],
  ["finalizing", "replied", "finalizing"],
  ["finalizing", "answered", "finalizing"],
  ["finalizing", "told-ended", "idle"],
  ["finalizing", "lost", "finalizing"],
  ["finalizing", "ended", "idle"],
])("%s, on %s, becomes %s", (phase, event, next) => {
  expect(turnPhaseAfter(phase, event)).toBe(next);
});

test.each<[boolean, boolean, TurnPhase]>([
  [false, false, "idle"],
  [true, false, "running"],
  [false, true, "finalizing"],
])("running %p and finalizing %p spell %s", (isTurnRunning, isFinalizingTurn, phase) => {
  expect(turnPhaseOf({ isTurnRunning, isFinalizingTurn })).toBe(phase);
});
