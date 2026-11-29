import { describe, expect, test } from "bun:test";
import { bridgeWorld } from "./_turn-bridge-world.ts";

const LINES = 12;
const WORDS_PER_LINE = 30;
const LONG_TEXT = Array.from(
  { length: LINES },
  (_, index) => `line ${index + 1} ${"word ".repeat(WORDS_PER_LINE)}`,
).join("\n");

describe("a queue that closed while its entry waited for the input gate", () => {
  test("types nothing once the gate frees: no piece and no Enter, and the entry answers seatGone", async () => {
    const world = await bridgeWorld();
    const queue = new AbortController();
    let freeGate: () => void = () => undefined;
    const gateHeld = new Promise<void>((resolve) => {
      freeGate = resolve;
    });
    const holder = world.seatInput.exclusive(world.seat, () => gateHeld);
    const waiting = world.entry.enter(world.seat, {
      text: "hello",
      signal: queue.signal,
      resumeAt: 0,
      onTyping: (): void => undefined,
      onEnter: (): void => undefined,
    });

    queue.abort();
    freeGate();
    await holder;
    const answer = await world.drive(waiting);

    expect(answer).toEqual({ kind: "seatGone" });
    expect(world.program.received()).toEqual([]);
  });

  test("stops an entry under way: no further piece and no Enter after the queue closed", async () => {
    const world = await bridgeWorld();
    const queue = new AbortController();
    let pastes = 0;
    world.program.afterInput((keys: string): void => {
      if (keys.startsWith("\u001b[200~")) {
        pastes += 1;
      }
      if (pastes === 1) {
        queue.abort();
      }
    });

    const answer = await world.drive(
      world.entry.enter(world.seat, {
        text: LONG_TEXT,
        signal: queue.signal,
        resumeAt: 0,
        onTyping: (): void => undefined,
        onEnter: (): void => undefined,
      }),
    );

    expect(answer).toEqual({ kind: "seatGone" });
    expect(world.program.received().filter((keys) => keys === "\r")).toEqual([]);
    expect(pastes).toBe(1);
  });
});
