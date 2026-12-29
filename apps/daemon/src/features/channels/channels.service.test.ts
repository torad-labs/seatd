import { describe, expect, test } from "bun:test";
import { createManualClock } from "@seatd/host/manual-clock.memory";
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
  test("signals sent early are kept as one for the next wait; a later one wakes all current waits on its own channel", async () => {
    const { channels } = world();
    expect(channels.signal("selection-ready")).toBe(0);
    expect(channels.signal("selection-ready")).toBe(0);
    expect(await written(channels.wait("selection-ready", OPEN_WAIT))).toBe(true);
    const later = channels.wait("selection-ready", OPEN_WAIT);
    expect(channels.signal("selection-ready")).toBe(1);
    expect(await written(later)).toBe(true);
    const first = channels.wait("selection-ready", OPEN_WAIT);
    const second = channels.wait("selection-ready", OPEN_WAIT);
    const other = channels.wait("case-done", OPEN_WAIT);
    expect(channels.signal("selection-ready")).toBe(TWO_WAITS);
    expect(await written(first)).toBe(true);
    expect(await written(second)).toBe(true);
    expect(channels.signal("case-done")).toBe(1);
    expect(await written(other)).toBe(true);
  });

  test("past the kept-signal cap, the oldest kept signal is forgotten and the newest is kept", async () => {
    const { clock, channels } = world();
    for (let index = 0; index <= KEPT_SIGNAL_LIMIT; index += 1) {
      expect(channels.signal(`signal-${index}`)).toBe(0);
    }
    expect(await written(channels.wait(`signal-${KEPT_SIGNAL_LIMIT}`, OPEN_WAIT))).toBe(true);
    const forgotten = channels.wait("signal-0", OPEN_WAIT);
    clock.advance(DEADLINE_MS);
    expect(await written(forgotten)).toBe(false);
  });

  test("neither timeout nor disconnect consumes the next signal, even when an already-gone caller asks first", async () => {
    const { clock, channels } = world();
    const name = "selection-ready";
    const timersBefore = clock.pendingTimers;
    const waited = channels.wait(name, OPEN_WAIT);
    clock.advance(BEFORE_DEADLINE_MS);
    clock.advance(1);
    expect(await written(waited)).toBe(false);
    expect(channels.signal(name)).toBe(0);
    expect(await written(channels.wait(name, OPEN_WAIT))).toBe(true);
    const connection = new AbortController();
    const options = { timeoutMs: DEADLINE_MS, lifetime: connection.signal };
    const left = channels.wait(name, options);
    connection.abort();
    expect(await written(left)).toBe(false);
    expect(clock.pendingTimers).toBe(timersBefore);
    expect(channels.signal(name)).toBe(0);
    expect(await written(channels.wait(name, options))).toBe(false);
    expect(await written(channels.wait(name, OPEN_WAIT))).toBe(true);
  });
});

describe("a signal handed to a wait whose reply is never written", () => {
  test("when every delivery is returned the signal stays available through another missed reply", async () => {
    const { channels } = world();
    const first = channels.wait("selection-ready", OPEN_WAIT);
    const second = channels.wait("selection-ready", OPEN_WAIT);
    expect(channels.signal("selection-ready")).toBe(TWO_WAITS);
    await unwritten(first);
    await unwritten(second);
    await unwritten(channels.wait("selection-ready", OPEN_WAIT));
    expect(await written(channels.wait("selection-ready", OPEN_WAIT))).toBe(true);
  });

  test("delivered to one wait and returned by another, nothing is kept", async () => {
    const { clock, channels } = world();
    const kept = channels.wait("selection-ready", OPEN_WAIT);
    const lost = channels.wait("selection-ready", OPEN_WAIT);
    expect(channels.signal("selection-ready")).toBe(TWO_WAITS);
    const end = await kept;
    if (!end.isSignaled) {
      throw new Error("the wait was not signaled");
    }
    expect(end.handover.delivered()).toBe(true);
    expect(end.handover.returned()).toBe(false);
    expect(end.handover.delivered()).toBe(false);
    await unwritten(lost);
    const later = channels.wait("selection-ready", OPEN_WAIT);
    clock.advance(DEADLINE_MS);
    expect(await written(later)).toBe(false);
  });

  test("returned while another wait is parked, it goes to that wait", async () => {
    const { channels } = world();
    const lost = channels.wait("selection-ready", OPEN_WAIT);
    expect(channels.signal("selection-ready")).toBe(1);
    const parked = channels.wait("selection-ready", OPEN_WAIT);
    await unwritten(lost);
    expect(await written(parked)).toBe(true);
  });
});
