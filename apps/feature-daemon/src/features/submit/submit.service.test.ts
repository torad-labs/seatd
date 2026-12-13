import { describe, expect, test } from "bun:test";
import {
  cooperative,
  dropsPaste,
  ENTER,
  hashOf,
  limits,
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
import { INPUT_UNAVAILABLE } from "./input-line.policy.ts";
import type { SubmitLimits } from "./submit.types.ts";

const SEAT_EXIT_MS = 500;
const SCREEN_CHANGE_MS = 30;
const QUIET_CHANGE_MS = 32;
/** The first poll tick after the quiet change, the ticks falling every five milliseconds from the start of the wait. */
const QUIET_CHANGE_SEEN_AT_MS = 35;

describe("submit service: the closed loop", () => {
  test("pastes into an empty input first, sees the echo, presses Enter once and sees the input cleared", async () => {
    const { clock, keyboard, screen, service } = rig({ tui: cooperative });

    const result = await settle(clock, service.submit(seat, "hello"));

    expect(result).toEqual({
      ok: true,
      value: { outcome: { kind: "submitted", attempts: 1 }, screenHash: hashOf(screen) },
    });
    expect(keyboard.sent(seat)).toEqual([`${PASTE_START}hello${PASTE_END}`, ENTER]);
    expect(clock.monotonicMs()).toBe(START_MS);
  });

  test("never presses Enter a second time when the first press is swallowed, reporting inputNeverCleared attempts 1", async () => {
    const { clock, keyboard, service } = rig({ tui: swallowingFirstEnter() });

    const result = await settle(clock, service.submit(seat, "hello"));

    expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "inputNeverCleared", attempts: 1 });
    expect(keyboard.sent(seat).slice(1)).toEqual([ENTER]);
    expect(clock.monotonicMs() - START_MS).toBe(limits.waitMs);
  });

  test("gives up after one Enter press that never clears the input", async () => {
    const { clock, keyboard, screen, service } = rig({ tui: neverClears });

    const result = await settle(clock, service.submit(seat, "hello"));

    expect(result).toEqual({
      ok: true,
      value: { outcome: { kind: "inputNeverCleared", attempts: 1 }, screenHash: hashOf(screen) },
    });
    expect(keyboard.sent(seat).slice(1)).toEqual([ENTER]);
    expect(clock.monotonicMs() - START_MS).toBe(limits.waitMs);
  });
});

describe("submit service: an input that is not empty", () => {
  test("types nothing and leaves a draft as it was when the input is never seen empty", async () => {
    const draft = "half a thought\nand a second line";
    const { clock, keyboard, screen, service } = rig({ tui: cooperative, line: draft });

    const result = await settle(clock, service.submit(seat, "hello"));

    expect(result).toEqual({
      ok: true,
      value: { outcome: { kind: "inputNotEmpty", attempts: 0 }, screenHash: hashOf(screen) },
    });
    expect(keyboard.sent(seat)).toEqual([]);
    expect(screen.readInputLine(seat)).toEqual({ ok: true, value: draft });
    expect(clock.monotonicMs() - START_MS).toBe(limits.waitMs);
  });

  test("pastes once the writer of a draft has sent it and the input is empty within the wait", async () => {
    const { clock, keyboard, screen, service } = rig({ tui: cooperative, line: "a draft being sent" });
    clock.setTimer(SCREEN_CHANGE_MS, () => screen.show(seat, ""));

    const result = await settle(clock, service.submit(seat, "hello"));

    expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "submitted", attempts: 1 });
    expect(keyboard.sent(seat)).toEqual([`${PASTE_START}hello${PASTE_END}`, ENTER]);
    expect(clock.monotonicMs() - START_MS).toBe(SCREEN_CHANGE_MS);
  });

  test("types nothing when the input region is not drawn, which is no draft", async () => {
    const { clock, keyboard, screen, service } = rig({ tui: cooperative, line: INPUT_UNAVAILABLE });

    const result = await settle(clock, service.submit(seat, "hello"));

    expect(result).toEqual({
      ok: true,
      value: { outcome: { kind: "inputUnavailable", attempts: 0 }, screenHash: hashOf(screen) },
    });
    expect(keyboard.sent(seat)).toEqual([]);
    expect(clock.monotonicMs() - START_MS).toBe(limits.waitMs);
  });
});

describe("submit service: a loop that stops short", () => {
  test("never presses Enter when the paste is not echoed", async () => {
    const { clock, keyboard, screen, service } = rig({ tui: dropsPaste });

    const result = await settle(clock, service.submit(seat, "hello"));

    expect(result).toEqual({
      ok: true,
      value: { outcome: { kind: "pasteNotEchoed", attempts: 0 }, screenHash: hashOf(screen) },
    });
    expect(keyboard.sent(seat)).toEqual([`${PASTE_START}hello${PASTE_END}`]);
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

describe("submit service: losing a recipient during a held turn", () => {
  test("losing the episode before the paste is a refusal with no keys sent", async () => {
    const { clock, keyboard, screen, seatInput, service } = rig({ tui: cooperative, line: "draft" });
    let isCurrent = true;
    clock.setTimer(SCREEN_CHANGE_MS, () => {
      isCurrent = false;
      screen.show(seat, "");
    });

    const result = await settle(
      clock,
      seatInput.exclusive(seat, () =>
        service.submitInHeldTurn(seat, "hello", { isCurrent: () => isCurrent }),
      ),
    );

    expect(result).toEqual({ ok: false, error: { kind: "seatGone", seat } });
    expect(keyboard.sent(seat)).toEqual([]);
  });

  test("an echo from the replacement cannot trigger Enter or erase the fact that the paste landed", async () => {
    const { clock, keyboard, screen, seatInput, service } = rig({ tui: dropsPaste });
    let isCurrent = true;
    clock.setTimer(SCREEN_CHANGE_MS, () => {
      isCurrent = false;
      screen.show(seat, "hello");
    });

    const result = await settle(
      clock,
      seatInput.exclusive(seat, () =>
        service.submitInHeldTurn(seat, "hello", { isCurrent: () => isCurrent }),
      ),
    );

    expect(result).toEqual({ ok: false, error: { kind: "actuationUncertain", attempts: 0 } });
    expect(keyboard.sent(seat)).toEqual([`${PASTE_START}hello${PASTE_END}`]);
  });

  test("a screen lost while waiting for the input to clear preserves the one Enter", async () => {
    const { clock, keyboard, screen, seatInput, service } = rig({ tui: neverClears });
    clock.setTimer(SCREEN_CHANGE_MS, () => screen.removeSeat(seat));

    const result = await settle(
      clock,
      seatInput.exclusive(seat, () => service.submitInHeldTurn(seat, "hello")),
    );

    expect(result).toEqual({ ok: false, error: { kind: "actuationUncertain", attempts: 1 } });
    expect(keyboard.sent(seat)).toEqual([`${PASTE_START}hello${PASTE_END}`, ENTER]);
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
      } else if (keys === ENTER) {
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
      } else if (keys === ENTER) {
        screen.show(target, "");
      }
    });

    const result = await settle(clock, service.submit(seat, "hello"));

    expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "submitted", attempts: 1 });
    expect(clock.monotonicMs() - START_MS).toBe(QUIET_CHANGE_SEEN_AT_MS);
  });
});
