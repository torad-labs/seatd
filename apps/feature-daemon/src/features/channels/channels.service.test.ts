import { describe, expect, test } from "bun:test";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { createChannelService } from "./channels.service.ts";

const DEADLINE_MS = 1000;
const BEFORE_DEADLINE_MS = 999;
const TWO_WAITS = 2;
const KEPT_SIGNAL_LIMIT = 1024;
/** The lifetime of a caller whose connection stays open. */
const LIVE: AbortSignal = new AbortController().signal;
/** A wait to the deadline by a caller who stays. */
const OPEN_WAIT = { timeoutMs: DEADLINE_MS, lifetime: LIVE } as const;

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
    const first = channels.wait("selection-ready", OPEN_WAIT);
    const second = channels.wait("selection-ready", OPEN_WAIT);
    const other = channels.wait("case-done", OPEN_WAIT);
    expect(channels.signal("selection-ready")).toBe(TWO_WAITS);
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(channels.signal("case-done")).toBe(1);
    expect(await other).toBe(true);
  });

  test("a signal no one waits for is kept once, for the next wait, which returns at once", async () => {
    const { channels } = world();
    expect(channels.signal("selection-ready")).toBe(0);
    expect(await channels.wait("selection-ready", OPEN_WAIT)).toBe(true);
    const later = channels.wait("selection-ready", OPEN_WAIT);
    expect(channels.signal("selection-ready")).toBe(1);
    expect(await later).toBe(true);
  });

  test("past the kept-signal cap, the oldest kept signal is forgotten and the newest is kept", async () => {
    const { clock, channels } = world();
    for (let index = 0; index <= KEPT_SIGNAL_LIMIT; index += 1) {
      expect(channels.signal(`signal-${index}`)).toBe(0);
    }
    expect(await channels.wait(`signal-${KEPT_SIGNAL_LIMIT}`, OPEN_WAIT)).toBe(true);
    const forgotten = channels.wait("signal-0", OPEN_WAIT);
    clock.advance(DEADLINE_MS);
    expect(await forgotten).toBe(false);
  });

  test("a wait whose deadline passes answers unsignaled, and a later signal is kept rather than lost to it", async () => {
    const { clock, channels } = world();
    const waited = channels.wait("selection-ready", OPEN_WAIT);
    clock.advance(BEFORE_DEADLINE_MS);
    clock.advance(1);
    expect(await waited).toBe(false);
    expect(channels.signal("selection-ready")).toBe(0);
    expect(await channels.wait("selection-ready", OPEN_WAIT)).toBe(true);
  });
});

describe("a wait whose caller has gone", () => {
  test("a wait whose caller leaves ends then, holds no timer, and a later signal is kept for the next wait", async () => {
    const { clock, channels } = world();
    const timersBefore = clock.pendingTimers;
    const connection = new AbortController();
    const left = channels.wait("selection-ready", { timeoutMs: DEADLINE_MS, lifetime: connection.signal });
    connection.abort();
    expect(await left).toBe(false);
    expect(clock.pendingTimers).toBe(timersBefore);
    expect(channels.signal("selection-ready")).toBe(0);
    expect(await channels.wait("selection-ready", OPEN_WAIT)).toBe(true);
  });

  test("a wait from a caller already gone takes no kept signal", async () => {
    const { channels } = world();
    const gone = new AbortController();
    gone.abort();
    expect(channels.signal("selection-ready")).toBe(0);
    const late = channels.wait("selection-ready", { timeoutMs: DEADLINE_MS, lifetime: gone.signal });
    expect(await late).toBe(false);
    expect(await channels.wait("selection-ready", OPEN_WAIT)).toBe(true);
  });
});
