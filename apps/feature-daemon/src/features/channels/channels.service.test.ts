import { describe, expect, test } from "bun:test";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { type ChannelService, createChannelService } from "./channels.service.ts";

const DEADLINE_MS = 1000;
const BEFORE_DEADLINE_MS = 999;
const TWO_WAITS = 2;
const KEPT_SIGNAL_LIMIT = 1024;
/** The lifetime of a caller whose connection stays open. */
const LIVE: AbortSignal = new AbortController().signal;
/** A wait to the deadline by a caller who stays. */
const OPEN_WAIT = { timeoutMs: DEADLINE_MS, lifetime: LIVE } as const;

type WaitEnd = Awaited<ReturnType<ChannelService["wait"]>>;

function world(): {
  clock: ReturnType<typeof createManualClock>;
  channels: ReturnType<typeof createChannelService>;
} {
  const clock = createManualClock();
  return { clock, channels: createChannelService({ clock }) };
}

/** What the caller hears when its reply is written: whether the wait was signaled, the signal then its own. */
async function written(wait: Promise<WaitEnd>): Promise<boolean> {
  const end = await wait;
  if (end.isSignaled) {
    end.handover.delivered();
  }
  return end.isSignaled;
}

/** A signaled wait whose reply is never written: its signal goes back. */
async function unwritten(wait: Promise<WaitEnd>): Promise<void> {
  const end = await wait;
  if (!end.isSignaled) {
    throw new Error("the wait was not signaled");
  }
  end.handover.returned();
}

describe("named channels, as tmux wait-for keeps them", () => {
  test("a signal wakes every wait on its channel, and only on its channel", async () => {
    const { channels } = world();
    const first = channels.wait("selection-ready", OPEN_WAIT);
    const second = channels.wait("selection-ready", OPEN_WAIT);
    const other = channels.wait("case-done", OPEN_WAIT);
    const signaled = channels.signal("selection-ready");
    expect(await written(first)).toBe(true);
    expect(await written(second)).toBe(true);
    expect(await signaled).toBe(TWO_WAITS);
    const otherSignaled = channels.signal("case-done");
    expect(await written(other)).toBe(true);
    expect(await otherSignaled).toBe(1);
  });

  test("a signal no one waits for is kept once, for the next wait, which returns at once", async () => {
    const { channels } = world();
    expect(await channels.signal("selection-ready")).toBe(0);
    expect(await written(channels.wait("selection-ready", OPEN_WAIT))).toBe(true);
    const later = channels.wait("selection-ready", OPEN_WAIT);
    const signaled = channels.signal("selection-ready");
    expect(await written(later)).toBe(true);
    expect(await signaled).toBe(1);
  });

  test("past the kept-signal cap, the oldest kept signal is forgotten and the newest is kept", async () => {
    const { clock, channels } = world();
    for (let index = 0; index <= KEPT_SIGNAL_LIMIT; index += 1) {
      expect(await channels.signal(`signal-${index}`)).toBe(0);
    }
    expect(await written(channels.wait(`signal-${KEPT_SIGNAL_LIMIT}`, OPEN_WAIT))).toBe(true);
    const forgotten = channels.wait("signal-0", OPEN_WAIT);
    clock.advance(DEADLINE_MS);
    expect(await written(forgotten)).toBe(false);
  });

  test("a wait whose deadline passes answers unsignaled, and a later signal is kept rather than lost to it", async () => {
    const { clock, channels } = world();
    const waited = channels.wait("selection-ready", OPEN_WAIT);
    clock.advance(BEFORE_DEADLINE_MS);
    clock.advance(1);
    expect(await written(waited)).toBe(false);
    expect(await channels.signal("selection-ready")).toBe(0);
    expect(await written(channels.wait("selection-ready", OPEN_WAIT))).toBe(true);
  });
});

describe("a wait whose caller has gone", () => {
  test("a wait whose caller leaves ends then, holds no timer, and a later signal is kept for the next wait", async () => {
    const { clock, channels } = world();
    const timersBefore = clock.pendingTimers;
    const connection = new AbortController();
    const left = channels.wait("selection-ready", { timeoutMs: DEADLINE_MS, lifetime: connection.signal });
    connection.abort();
    expect(await written(left)).toBe(false);
    expect(clock.pendingTimers).toBe(timersBefore);
    expect(await channels.signal("selection-ready")).toBe(0);
    expect(await written(channels.wait("selection-ready", OPEN_WAIT))).toBe(true);
  });

  test("a wait from a caller already gone takes no kept signal", async () => {
    const { channels } = world();
    const gone = new AbortController();
    gone.abort();
    expect(await channels.signal("selection-ready")).toBe(0);
    const late = channels.wait("selection-ready", { timeoutMs: DEADLINE_MS, lifetime: gone.signal });
    expect(await written(late)).toBe(false);
    expect(await written(channels.wait("selection-ready", OPEN_WAIT))).toBe(true);
  });
});

describe("a signal handed to a wait whose reply is never written", () => {
  test("returned by every wait it woke, it counts none and is kept for the next wait", async () => {
    const { channels } = world();
    const first = channels.wait("selection-ready", OPEN_WAIT);
    const second = channels.wait("selection-ready", OPEN_WAIT);
    const signaled = channels.signal("selection-ready");
    await unwritten(first);
    await unwritten(second);
    expect(await signaled).toBe(0);
    expect(await written(channels.wait("selection-ready", OPEN_WAIT))).toBe(true);
  });

  test("delivered to one wait and returned by another, it counts the one and nothing is kept", async () => {
    const { clock, channels } = world();
    const kept = channels.wait("selection-ready", OPEN_WAIT);
    const lost = channels.wait("selection-ready", OPEN_WAIT);
    const signaled = channels.signal("selection-ready");
    expect(await written(kept)).toBe(true);
    await unwritten(lost);
    expect(await signaled).toBe(1);
    const later = channels.wait("selection-ready", OPEN_WAIT);
    clock.advance(DEADLINE_MS);
    expect(await written(later)).toBe(false);
  });

  test("a kept signal taken by a wait whose reply is never written is kept again", async () => {
    const { channels } = world();
    expect(await channels.signal("selection-ready")).toBe(0);
    await unwritten(channels.wait("selection-ready", OPEN_WAIT));
    expect(await written(channels.wait("selection-ready", OPEN_WAIT))).toBe(true);
  });

  test("returned while another wait is parked, it goes to that wait", async () => {
    const { channels } = world();
    const lost = channels.wait("selection-ready", OPEN_WAIT);
    const signaled = channels.signal("selection-ready");
    const parked = channels.wait("selection-ready", OPEN_WAIT);
    await unwritten(lost);
    expect(await signaled).toBe(0);
    expect(await written(parked)).toBe(true);
  });

  test("a handover settles once", async () => {
    const { channels } = world();
    const woken = channels.wait("selection-ready", OPEN_WAIT);
    const signaled = channels.signal("selection-ready");
    const end = await woken;
    if (!end.isSignaled) {
      throw new Error("the wait was not signaled");
    }
    end.handover.delivered();
    expect(() => end.handover.returned()).toThrow("settled twice");
    expect(await signaled).toBe(1);
  });
});
