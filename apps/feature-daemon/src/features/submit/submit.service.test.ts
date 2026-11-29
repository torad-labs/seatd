import { describe, expect, test } from "bun:test";
import {
  CLEAR,
  cooperative,
  dropsPaste,
  ENTER,
  hashOf,
  ignoresClear,
  limits,
  MAX_ATTEMPTS,
  neverClears,
  PASTE_END,
  PASTE_START,
  rig,
  START_MS,
  seat,
  seatName,
  settle,
  swallowingFirstEnter,
} from "./_submit-world.ts";
import type { SubmitLimits } from "./submit.types.ts";

const SEAT_EXIT_MS = 500;
const SCREEN_CHANGE_MS = 30;
const QUIET_CHANGE_MS = 32;
/** The first poll tick after the quiet change, the ticks falling every five milliseconds from the start of the wait. */
const QUIET_CHANGE_SEEN_AT_MS = 35;

describe("submit service: the closed loop", () => {
  test("clears, pastes, sees the echo, presses Enter once and sees the input cleared", async () => {
    const { clock, keyboard, screen, service } = rig({ tui: cooperative, line: "leftover" });

    const result = await settle(clock, service.submit(seat, "hello"));

    expect(result).toEqual({
      ok: true,
      value: { outcome: { kind: "submitted", attempts: 1 }, screenHash: hashOf(screen) },
    });
    expect(keyboard.sent(seat)).toEqual([CLEAR, `${PASTE_START}hello${PASTE_END}`, ENTER]);
    expect(clock.monotonicMs()).toBe(START_MS);
  });

  test("presses Enter again when the first press is swallowed, and reports two attempts", async () => {
    const { clock, keyboard, service } = rig({ tui: swallowingFirstEnter() });

    const result = await settle(clock, service.submit(seat, "hello"));

    expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "submitted", attempts: 2 });
    expect(keyboard.sent(seat).slice(2)).toEqual([ENTER, ENTER]);
    expect(clock.monotonicMs() - START_MS).toBe(limits.waitMs);
  });

  test("gives up after three Enter presses that never clear the input", async () => {
    const { clock, keyboard, screen, service } = rig({ tui: neverClears });

    const result = await settle(clock, service.submit(seat, "hello"));

    expect(result).toEqual({
      ok: true,
      value: { outcome: { kind: "inputNeverCleared", attempts: MAX_ATTEMPTS }, screenHash: hashOf(screen) },
    });
    expect(keyboard.sent(seat).slice(2)).toEqual([ENTER, ENTER, ENTER]);
    expect(clock.monotonicMs() - START_MS).toBe(MAX_ATTEMPTS * limits.waitMs);
  });
});

describe("submit service: a loop that stops short", () => {
  test("pastes nothing when the cleared input is never seen empty", async () => {
    const { clock, keyboard, screen, service } = rig({ tui: ignoresClear, line: "leftover" });

    const result = await settle(clock, service.submit(seat, "hello"));

    expect(result).toEqual({
      ok: true,
      value: { outcome: { kind: "clearNotObserved", attempts: 0 }, screenHash: hashOf(screen) },
    });
    expect(keyboard.sent(seat)).toEqual([CLEAR]);
    expect(clock.monotonicMs() - START_MS).toBe(limits.waitMs);
  });

  test("never presses Enter when the paste is not echoed", async () => {
    const { clock, keyboard, screen, service } = rig({ tui: dropsPaste });

    const result = await settle(clock, service.submit(seat, "hello"));

    expect(result).toEqual({
      ok: true,
      value: { outcome: { kind: "pasteNotEchoed", attempts: 0 }, screenHash: hashOf(screen) },
    });
    expect(keyboard.sent(seat)).toEqual([CLEAR, `${PASTE_START}hello${PASTE_END}`]);
    expect(clock.monotonicMs() - START_MS).toBe(limits.waitMs);
  });

  test("refuses text holding the paste end marker and writes nothing", async () => {
    const { clock, keyboard, service } = rig({ tui: cooperative });

    const result = await settle(clock, service.submit(seat, `a${PASTE_END}b`));

    expect(result).toEqual({ ok: false, error: { kind: "pasteMarkerInText" } });
    expect(keyboard.sent(seat)).toEqual([]);
  });

  test("reports an unknown seat as gone, before it looks at the text", async () => {
    const { clock, service } = rig({ tui: cooperative });
    const stranger = seatName("builder-z");

    expect(await settle(clock, service.submit(stranger, "hello"))).toEqual({
      ok: false,
      error: { kind: "seatGone", seat: stranger },
    });
    expect(await settle(clock, service.submit(stranger, `a${PASTE_END}b`))).toEqual({
      ok: false,
      error: { kind: "seatGone", seat: stranger },
    });
  });
});

describe("submit service: waiting on the screen", () => {
  test("stops waiting the moment the seat exits", async () => {
    const { clock, keyboard, screen, service } = rig({ tui: dropsPaste });
    clock.setTimer(SEAT_EXIT_MS, () => {
      keyboard.removeSeat(seat);
      screen.removeSeat(seat);
    });

    const result = await settle(clock, service.submit(seat, "hello"));

    expect(result).toEqual({ ok: false, error: { kind: "seatGone", seat } });
    expect(clock.monotonicMs() - START_MS).toBe(SEAT_EXIT_MS);
  });

  test("a screen change wakes the wait before the poll tick", async () => {
    const slowLimits: SubmitLimits = { ...limits, pollMs: 1000 };
    const { clock, keyboard, screen, service } = rig({ tui: dropsPaste, limits: slowLimits });
    keyboard.onKeys((target, keys) => {
      if (keys.startsWith(PASTE_START)) {
        clock.setTimer(SCREEN_CHANGE_MS, () => screen.show(target, "hello"));
      } else if (keys === CLEAR || keys === ENTER) {
        screen.show(target, "");
      }
    });

    const result = await settle(clock, service.submit(seat, "hello"));

    expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "submitted", attempts: 1 });
    expect(clock.monotonicMs() - START_MS).toBe(SCREEN_CHANGE_MS);
  });

  test("the poll tick catches a change no notice announced", async () => {
    const { clock, keyboard, screen, service } = rig({ tui: cooperative });
    keyboard.onKeys((target, keys) => {
      if (keys.startsWith(PASTE_START)) {
        clock.setTimer(QUIET_CHANGE_MS, () => screen.showQuietly(target, "hello"));
      } else if (keys === CLEAR || keys === ENTER) {
        screen.show(target, "");
      }
    });

    const result = await settle(clock, service.submit(seat, "hello"));

    expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "submitted", attempts: 1 });
    expect(clock.monotonicMs() - START_MS).toBe(QUIET_CHANGE_SEEN_AT_MS);
  });
});
