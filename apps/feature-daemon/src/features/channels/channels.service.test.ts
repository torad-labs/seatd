import { describe, expect, test } from "bun:test";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { createChannelService } from "./channels.service.ts";

const DEADLINE_MS = 1000;
const BEFORE_DEADLINE_MS = 999;
const TWO_WAITS = 2;
const KEPT_SIGNAL_LIMIT = 1024;

function world(): {
  clock: ReturnType<typeof createManualClock>;
  channels: ReturnType<typeof createChannelService>;
} {
  const clock = createManualClock();
  return { clock, channels: createChannelService({ clock }) };
}

describe("named channels, as tmux wait-for keeps them", () => {
  test("a signal wakes every wait on its channel, and only on its channel", async () => {
    const { channels } = world();
    const first = channels.wait("selection-ready", DEADLINE_MS);
    const second = channels.wait("selection-ready", DEADLINE_MS);
    const other = channels.wait("case-done", DEADLINE_MS);
    expect(channels.signal("selection-ready")).toBe(TWO_WAITS);
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(channels.signal("case-done")).toBe(1);
    expect(await other).toBe(true);
  });

  test("a signal no one waits for is kept once, for the next wait, which returns at once", async () => {
    const { channels } = world();
    expect(channels.signal("selection-ready")).toBe(0);
    expect(await channels.wait("selection-ready", DEADLINE_MS)).toBe(true);
    const later = channels.wait("selection-ready", DEADLINE_MS);
    expect(channels.signal("selection-ready")).toBe(1);
    expect(await later).toBe(true);
  });

  test("past the kept-signal cap, the oldest kept signal is forgotten and the newest is kept", async () => {
    const { clock, channels } = world();
    for (let index = 0; index <= KEPT_SIGNAL_LIMIT; index += 1) {
      expect(channels.signal(`signal-${index}`)).toBe(0);
    }
    expect(await channels.wait(`signal-${KEPT_SIGNAL_LIMIT}`, DEADLINE_MS)).toBe(true);
    const forgotten = channels.wait("signal-0", DEADLINE_MS);
    clock.advance(DEADLINE_MS);
    expect(await forgotten).toBe(false);
  });

  test("a wait whose deadline passes answers unsignaled, and a later signal is kept rather than lost to it", async () => {
    const { clock, channels } = world();
    const waited = channels.wait("selection-ready", DEADLINE_MS);
    clock.advance(BEFORE_DEADLINE_MS);
    clock.advance(1);
    expect(await waited).toBe(false);
    expect(channels.signal("selection-ready")).toBe(0);
    expect(await channels.wait("selection-ready", DEADLINE_MS)).toBe(true);
  });
});
