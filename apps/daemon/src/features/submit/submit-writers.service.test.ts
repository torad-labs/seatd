import { describe, expect, test } from "bun:test";
import type { ManualClock } from "@seatd/host/manual-clock.memory";
import { seatNamed } from "#kernel/_seat-names.ts";
import { cooperative, ENTER, PASTE_END, PASTE_START, rig, seat, settle, type Tui } from "./_submit-world.ts";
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

test("a held writer and two ordinary submits each finish in order without interleaving slow echoes", async () => {
  let tui: Tui = cooperative;
  const { clock, keyboard, screen, seatInput, service } = rig({
    tui: (keys: string, line: string): string | undefined => tui(keys, line),
  });
  tui = slowEcho(clock, screen);
  const held = seatInput.exclusive(seat, () => service.submitInHeldTurn(seat, "held"));
  const results = await settle(
    clock,
    Promise.all([held, service.submit(seat, "first"), service.submit(seat, "second")]),
  );
  for (const result of results) {
    expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "submitted", attempts: 1 });
  }
  expect(keyboard.sent(seat)).toEqual(
    ["held", "first", "second"].flatMap((text) => [`${PASTE_START}${text}${PASTE_END}`, ENTER]),
  );
});

describe("one writer at a time per seat: another seat", () => {
  test("a submit to another seat does not wait for a turn held on this one", async () => {
    const otherSeat = seatNamed("builder-b");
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
    expect(keyboard.sent(otherSeat)).toEqual([`${PASTE_START}elsewhere${PASTE_END}`, ENTER]);
    expect(keyboard.sent(seat)).toEqual([]);
    release();
    await holding;
  });
});
