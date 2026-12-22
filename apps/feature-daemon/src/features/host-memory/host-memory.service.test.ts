import { describe, expect, test } from "bun:test";
import { createHostFactsMemory } from "@seatd/host/host-facts.memory";
import type { MemoryLevel } from "@seatd/protocol/verb-memory-wait";
import { createManualClock, type ManualClock } from "#kernel/manual-clock.memory.ts";
import {
  createHostMemoryService,
  type HostMemoryService,
  type MemoryWaitOutcome,
} from "./host-memory.service.ts";

/*
 * A caller waiting for the host's memory (`waitMemory`), over the memory host facts, whose figure each test moves, and
 * a manual clock: told at once when its level is met already, told once at the first read that meets it, and let go at
 * its deadline, when its connection closes or at the quiesce, with nothing read and no timer left once no one waits.
 */

/** 64 GiB. */
const TOTAL_BYTES = 68_719_476_736;
/** 40 GiB. */
const PLENTY = 42_949_672_960;
const BELOW_14G: MemoryLevel = { side: "below", bytes: 15_032_385_536 };
const AT_LEAST_16G: MemoryLevel = { side: "atLeast", bytes: 17_179_869_184 };
/** 15 GiB, between the two levels: neither low anew nor recovered. */
const BETWEEN = 16_106_127_360;
/** 13 GiB. */
const LOW = 13_958_643_712;

/** The period of the reads, and a deadline many of them long. */
const PERIOD_MS = 1000;
const WAIT_MS = 60_000;
const CALLERS = 20;
const READ_ERROR = "EMFILE: too many open files";

interface World {
  readonly clock: ManualClock;
  readonly service: HostMemoryService;
  /** Moves the machine's available memory; undefined, the host no longer says. */
  setAvailable(bytes: number | undefined): void;
  /** From now on every read of the machine's memory fails, as when the daemon has no file descriptor to spare. */
  failReads(): void;
  /** How often the machine's memory was read so far, all of it or what is available. */
  reads(): number;
}

function world(availableBytes: number | undefined): World {
  let availableNow = (): number | undefined => availableBytes;
  let reads = 0;
  const clock = createManualClock();
  const memory = createHostFactsMemory({
    get memoryBytes(): number {
      reads += 1;
      return TOTAL_BYTES;
    },
    availableMemoryBytes: () => {
      reads += 1;
      return availableNow();
    },
  });
  return {
    clock,
    service: createHostMemoryService({ memory, clock }),
    setAvailable: (bytes: number | undefined): void => {
      availableNow = (): number | undefined => bytes;
    },
    failReads: (): void => {
      availableNow = (): never => {
        throw new Error(READ_ERROR);
      };
    },
    reads: () => reads,
  };
}

interface HeldCaller {
  readonly done: Promise<MemoryWaitOutcome>;
  answer(): MemoryWaitOutcome | undefined;
  hangUp(): void;
}

function startWait(service: HostMemoryService, level: MemoryLevel, timeoutMs: number = WAIT_MS): HeldCaller {
  const connection = new AbortController();
  let answered: MemoryWaitOutcome | undefined;
  const done = service.wait({ level, timeoutMs, connectionLost: connection.signal }).then((outcome) => {
    answered = outcome;
    return outcome;
  });
  return { done, answer: () => answered, hangUp: (): void => connection.abort() };
}

/** Moves the clock and lets the answers it caused be heard. */
async function pass(clock: ManualClock, ms: number): Promise<void> {
  clock.advance(ms);
  await Promise.resolve();
  await Promise.resolve();
}

function read(availableBytes: number, facts: { isMet: boolean; hasWaited: boolean }): MemoryWaitOutcome {
  return { kind: "read", availableBytes, totalBytes: TOTAL_BYTES, ...facts };
}

describe("a caller waiting for memory to go low", () => {
  test("is held while enough is available, and told at the first read below the level", async () => {
    const { clock, service, setAvailable } = world(PLENTY);
    const caller = startWait(service, BELOW_14G);
    await pass(clock, PERIOD_MS);
    setAvailable(BELOW_14G.bytes);
    await pass(clock, PERIOD_MS);
    expect(caller.answer()).toBeUndefined();
    setAvailable(LOW);
    await pass(clock, PERIOD_MS);
    expect(caller.answer()).toEqual(read(LOW, { isMet: true, hasWaited: true }));
  });

  test("is told at once, without being held, when memory is low already", async () => {
    const { clock, service } = world(LOW);
    expect(await startWait(service, BELOW_14G).done).toEqual(read(LOW, { isMet: true, hasWaited: false }));
    expect(clock.pendingTimers).toBe(0);
  });
});

describe("a caller waiting for memory to recover", () => {
  test("is held through a figure above the low level but short of the recovery level, which it is told at", async () => {
    const { clock, service, setAvailable } = world(LOW);
    const caller = startWait(service, AT_LEAST_16G);
    setAvailable(BETWEEN);
    await pass(clock, PERIOD_MS);
    expect(caller.answer()).toBeUndefined();
    setAvailable(AT_LEAST_16G.bytes);
    await pass(clock, PERIOD_MS);
    expect(caller.answer()).toEqual(read(AT_LEAST_16G.bytes, { isMet: true, hasWaited: true }));
  });
});

describe("a caller whose level is not met", () => {
  test("is answered unmet with the figure at its deadline, and with a deadline of 0 only looks", async () => {
    const { clock, service } = world(PLENTY);
    expect(await startWait(service, BELOW_14G, 0).done).toEqual(
      read(PLENTY, { isMet: false, hasWaited: false }),
    );
    const caller = startWait(service, BELOW_14G);
    await pass(clock, WAIT_MS);
    expect(caller.answer()).toEqual(read(PLENTY, { isMet: false, hasWaited: true }));
    expect(clock.pendingTimers).toBe(0);
  });
});

describe("what waiting costs", () => {
  test("nothing is read and no timer runs while no one waits, before the first caller and after the last", async () => {
    const { clock, service, reads } = world(PLENTY);
    await pass(clock, WAIT_MS);
    expect({ reads: reads(), timers: clock.pendingTimers }).toEqual({ reads: 0, timers: 0 });
    const caller = startWait(service, BELOW_14G);
    await pass(clock, PERIOD_MS);
    caller.hangUp();
    expect(await caller.done).toEqual({ kind: "dropped" });
    const whileWaiting = reads();
    await pass(clock, WAIT_MS);
    expect({ reads: reads(), timers: clock.pendingTimers }).toEqual({ reads: whileWaiting, timers: 0 });
  });

  test("a period costs the same reads however many callers wait, and answers them all", async () => {
    const { clock, service, setAvailable, reads } = world(PLENTY);
    const first = startWait(service, BELOW_14G);
    const beforeOne = reads();
    await pass(clock, PERIOD_MS);
    const forOne = reads() - beforeOne;
    const callers = [first, ...Array.from({ length: CALLERS - 1 }, () => startWait(service, BELOW_14G))];
    const beforeAll = reads();
    setAvailable(LOW);
    await pass(clock, PERIOD_MS);
    expect(reads() - beforeAll).toBe(forOne);
    const low = read(LOW, { isMet: true, hasWaited: true });
    expect(callers.map((caller) => caller.answer())).toEqual(Array.from({ length: CALLERS }, () => low));
  });
});

describe("a host that gives no figure", () => {
  test("is said so at once, and to every held caller once the figure can no longer be read", async () => {
    const silent = world(undefined);
    expect(await startWait(silent.service, BELOW_14G).done).toEqual({ kind: "unreadable" });
    const { clock, service, setAvailable } = world(PLENTY);
    const caller = startWait(service, BELOW_14G);
    setAvailable(undefined);
    await pass(clock, PERIOD_MS);
    expect(caller.answer()).toEqual({ kind: "unreadable" });
  });
});

describe("a read that fails this time", () => {
  test("ends no wait: the caller is held on and told at the next read that works", async () => {
    const { clock, service, setAvailable, failReads } = world(PLENTY);
    const caller = startWait(service, BELOW_14G);
    failReads();
    const late = startWait(service, BELOW_14G);
    await pass(clock, PERIOD_MS);
    expect([caller.answer(), late.answer()]).toEqual([undefined, undefined]);
    setAvailable(LOW);
    await pass(clock, PERIOD_MS);
    const low = read(LOW, { isMet: true, hasWaited: true });
    expect([caller.answer(), late.answer()]).toEqual([low, low]);
  });

  test("is said with its reason to a caller that only looks or whose deadline comes, never as a figure", async () => {
    const { clock, service, failReads } = world(PLENTY);
    const caller = startWait(service, BELOW_14G);
    failReads();
    const failed: MemoryWaitOutcome = { kind: "failed", reason: `Error: ${READ_ERROR}` };
    expect(await startWait(service, BELOW_14G, 0).done).toEqual(failed);
    await pass(clock, WAIT_MS);
    expect(caller.answer()).toEqual(failed);
    expect(clock.pendingTimers).toBe(0);
  });
});

describe("the end of a wait that is no answer about memory", () => {
  test("the quiesce ends every held caller and every later one, and a late read answers none of them again", async () => {
    const { clock, service, setAvailable } = world(PLENTY);
    const held = startWait(service, BELOW_14G);
    service.endWaits();
    expect(await held.done).toEqual({ kind: "quiesced" });
    setAvailable(LOW);
    expect(await startWait(service, BELOW_14G).done).toEqual({ kind: "quiesced" });
    await pass(clock, WAIT_MS);
    expect(held.answer()).toEqual({ kind: "quiesced" });
    expect(clock.pendingTimers).toBe(0);
  });

  test("a caller whose connection closed before it asked is let go without a read", async () => {
    const { service, reads } = world(LOW);
    const connection = new AbortController();
    connection.abort();
    expect(
      await service.wait({ level: BELOW_14G, timeoutMs: WAIT_MS, connectionLost: connection.signal }),
    ).toEqual({ kind: "dropped" });
    expect(reads()).toBe(0);
  });
});
