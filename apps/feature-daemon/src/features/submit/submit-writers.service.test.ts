import { describe, expect, test } from "bun:test";
import type { ManualClock } from "#kernel/manual-clock.memory.ts";
import {
  CLEAR,
  cooperative,
  ENTER,
  PASTE_END,
  PASTE_START,
  rig,
  seat,
  seatName,
  settle,
  type Tui,
} from "./_submit-world.ts";
import type { ScreenObserverMemory } from "./screen-observer.memory.ts";

const ECHO_DELAY_MS = 300;

/** A TUI whose echo of each paste shows only 300 ms later, so a loop stays open long enough to be cut into. */
function slowEcho(clock: ManualClock, screen: ScreenObserverMemory): Tui {
  return (keys: string, line: string): string | undefined => {
    if (keys.startsWith(PASTE_START)) {
      const pasted = line + keys.slice(PASTE_START.length, -PASTE_END.length);
      clock.setTimer(ECHO_DELAY_MS, () => screen.show(seat, pasted));
      return undefined;
    }
    return cooperative(keys, line);
  };
}

describe("one writer at a time per seat: submits to one seat", () => {
  test("two submits to one seat run whole, one after the other, in the order they were asked", async () => {
    let tui: Tui = cooperative;
    const { clock, keyboard, screen, service } = rig({
      tui: (keys: string, line: string): string | undefined => tui(keys, line),
    });
    tui = slowEcho(clock, screen);

    const both = Promise.all([service.submit(seat, "first"), service.submit(seat, "second")]);
    const [first, second] = await settle(clock, both);

    expect<unknown>(first.ok && first.value.outcome).toEqual({ kind: "submitted", attempts: 1 });
    expect<unknown>(second.ok && second.value.outcome).toEqual({ kind: "submitted", attempts: 1 });
    expect(keyboard.sent(seat)).toEqual([
      CLEAR,
      `${PASTE_START}first${PASTE_END}`,
      ENTER,
      CLEAR,
      `${PASTE_START}second${PASTE_END}`,
      ENTER,
    ]);
  });

  test("a loop run inside a turn its caller holds finishes, and a submit asked meanwhile waits for that turn", async () => {
    let tui: Tui = cooperative;
    const { clock, keyboard, screen, seatInput, service } = rig({
      tui: (keys: string, line: string): string | undefined => tui(keys, line),
    });
    tui = slowEcho(clock, screen);

    const held = seatInput.exclusive(seat, () => service.submitInHeldTurn(seat, "held"));
    const asked = service.submit(seat, "asked");
    const [heldResult, askedResult] = await settle(clock, Promise.all([held, asked]));

    expect<unknown>(heldResult.ok && heldResult.value.outcome).toEqual({ kind: "submitted", attempts: 1 });
    expect<unknown>(askedResult.ok && askedResult.value.outcome).toEqual({ kind: "submitted", attempts: 1 });
    expect(keyboard.sent(seat)).toEqual([
      CLEAR,
      `${PASTE_START}held${PASTE_END}`,
      ENTER,
      CLEAR,
      `${PASTE_START}asked${PASTE_END}`,
      ENTER,
    ]);
  });
});

describe("one writer at a time per seat: another seat", () => {
  test("a submit to another seat does not wait for a turn held on this one", async () => {
    const otherSeat = seatName("builder-b");
    const { clock, keyboard, seatInput, service } = rig({ tui: cooperative, otherSeats: [otherSeat] });
    let release: () => void = (): void => undefined;
    const holding = seatInput.exclusive(
      seat,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );

    const result = await settle(clock, service.submit(otherSeat, "elsewhere"));

    expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "submitted", attempts: 1 });
    expect(keyboard.sent(otherSeat)).toEqual([CLEAR, `${PASTE_START}elsewhere${PASTE_END}`, ENTER]);
    expect(keyboard.sent(seat)).toEqual([]);
    release();
    await holding;
  });
});
