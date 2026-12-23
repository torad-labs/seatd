import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { createContainmentMembershipMemory } from "@seatd/host/containment-membership.memory";
import {
  createProcessFactsMemory,
  type MemoryProcess,
  type ProcessFactsMemory,
} from "@seatd/host/process-facts.memory";
import { parseProcessStart } from "@seatd/host/process-start";
import { createProcessObserver, type ProcessOwner } from "./process-observation.adapter.ts";

/*
 * The tie of a seat's key to its leader's first identity, over a scripted process table: a leader is retired only when
 * the host proves it gone, so live, reused and unreadable leaders keep their identities under capacity pressure, and a
 * leader the host cannot read, as every one is under a /proc replaced since the reader started, is never retired.
 */

const CAPACITY = 4096;
const TURNOVER = 4200;
const TEST_MS = 15_000;
const FROZEN_AT_MS = 1_000_000_000_000;
const CPU_TICKS = 7;
const MORE_TICKS = 8;
const ALIAS_START = 100;
const OWNERS = {
  live: { pid: 1, start: 10 },
  reused: { pid: 2, start: 20 },
  unreadable: { pid: 3, start: 30 },
  filler: { pid: 4, start: 40 },
  next: { pid: 5, start: 50 },
};

interface Edge {
  readonly facts: ProcessFactsMemory;
  readonly observer: ReturnType<typeof createProcessObserver>;
  put(
    pid: number,
    identity: number,
    options?: { readonly cpuTicks?: number; readonly isUnreadable?: boolean },
  ): ProcessOwner;
  remove(pid: number): void;
}

// The observer's scan budget runs on the wall clock. These tests drive thousands of synchronous observations over
// in-memory facts, so a descheduled run must not spend a budget that has no meaning here: the clock stands still.
beforeEach(() => {
  setSystemTime(new Date(FROZEN_AT_MS));
});
afterEach(() => {
  setSystemTime();
});

/** What a scripted leader refuses: its fact, when it is to read as the host not answering. */
function refusals(isUnreadable: boolean): MemoryProcess {
  if (isUnreadable) {
    return { unreadable: ["fact"] };
  }
  return {};
}

/** A process table of single-threaded leaders with no children, each a seat with no scope. */
function processEdge(): Edge {
  const facts = createProcessFactsMemory();
  return {
    facts,
    observer: createProcessObserver({ facts, membership: createContainmentMembershipMemory() }),
    put: (
      pid: number,
      identity: number,
      options: { readonly cpuTicks?: number; readonly isUnreadable?: boolean } = {},
    ): ProcessOwner => {
      const start = parseProcessStart(String(identity));
      if (start === undefined) {
        throw new Error(`no start ${identity}`);
      }
      facts.put(
        {
          pid,
          start,
          parent: 0,
          group: pid,
          terminal: 0,
          foregroundGroup: 0,
          isSessionLeader: false,
          run: "sleeping",
          cpuTicks: options.cpuTicks ?? CPU_TICKS,
          command: "leader",
        },
        refusals(options.isUnreadable === true),
      );
      return { pid, startedAtMs: identity };
    },
    remove: (pid: number): void => facts.remove(pid),
  };
}

test(
  "demonstrably retired leaders allow turnover beyond the identity capacity",
  () => {
    const edge = processEdge();
    for (let index = 0; index < TURNOVER; index += 1) {
      const owner = edge.put(index + 1, index + 1);
      const observation = edge.observer.observe(owner, { isFresh: true });
      if (observation.kind !== "known") {
        throw new Error(`Turnover ${index}: ${observation.reason}`);
      }
      edge.remove(owner.pid);
    }
    const owner = edge.put(TURNOVER + 1, TURNOVER + 1);
    expect(edge.observer.observe(owner, { isFresh: true })).toMatchObject({
      kind: "known",
      coverage: "tree",
      processes: [{ pid: owner.pid, identity: String(TURNOVER + 1), cpuTicks: CPU_TICKS }],
    });
  },
  TEST_MS,
);

test(
  "capacity pressure retains live, reused and unreadable identities, and retires none the host cannot read",
  () => {
    const edge = processEdge();
    const live = edge.put(OWNERS.live.pid, OWNERS.live.start);
    const reused = edge.put(OWNERS.reused.pid, OWNERS.reused.start);
    const unreadable = edge.put(OWNERS.unreadable.pid, OWNERS.unreadable.start);
    const protectedOwners = [live, reused, unreadable];
    for (const owner of protectedOwners) {
      expect(edge.observer.observe(owner, { isFresh: true }).kind).toBe("known");
    }
    edge.put(reused.pid, OWNERS.reused.start + 1);
    edge.put(unreadable.pid, OWNERS.unreadable.start, { isUnreadable: true });
    const filler = edge.put(OWNERS.filler.pid, OWNERS.filler.start);
    for (let index = 0; index < CAPACITY - protectedOwners.length; index += 1) {
      const owner = { ...filler, startedAtMs: index + ALIAS_START };
      const observation = edge.observer.observe(owner, { isFresh: true });
      if (observation.kind !== "known") {
        throw new Error(`Live capacity ${index} was unexpectedly refused: ${observation.reason}`);
      }
    }
    const next = edge.put(OWNERS.next.pid, OWNERS.next.start);
    expect(edge.observer.observe(next, { isFresh: true })).toMatchObject({
      kind: "unknown",
      reason: "leader identity observation budget exceeded",
    });
    // The filler unreadable, as every leader is where the host's process table cannot be shown to be the one it was.
    edge.put(filler.pid, OWNERS.filler.start, { isUnreadable: true });
    expect(edge.observer.observe(next, { isFresh: true })).toMatchObject({
      kind: "unknown",
      reason: "leader identity observation budget exceeded",
    });
    edge.remove(filler.pid);
    expect(edge.observer.observe(next, { isFresh: true }).kind).toBe("known");
    edge.put(live.pid, OWNERS.live.start, { cpuTicks: MORE_TICKS });
    expect(edge.observer.observe(live, { isFresh: true })).toMatchObject({
      kind: "known",
      processes: [{ identity: String(OWNERS.live.start), cpuTicks: MORE_TICKS }],
    });
    edge.put(live.pid, OWNERS.live.start + 1);
    edge.put(unreadable.pid, OWNERS.unreadable.start + 1);
    for (const owner of protectedOwners) {
      expect(edge.observer.observe(owner, { isFresh: true })).toMatchObject({
        kind: "unknown",
        reason: "the leader process identity changed",
      });
    }
  },
  TEST_MS,
);

test(
  "bounded retirement probes eventually reach retired leaders after a full live prefix",
  () => {
    const edge = processEdge();
    const live = edge.put(OWNERS.live.pid, OWNERS.live.start);
    for (let index = 0; index < CAPACITY - 1; index += 1) {
      const observation = edge.observer.observe({ ...live, startedAtMs: index }, { isFresh: true });
      if (observation.kind !== "known") {
        throw new Error(`Live prefix ${index} was unexpectedly refused: ${observation.reason}`);
      }
    }
    const retired = edge.put(OWNERS.reused.pid, OWNERS.reused.start);
    expect(edge.observer.observe(retired, { isFresh: true }).kind).toBe("known");
    const next = edge.put(OWNERS.unreadable.pid, OWNERS.unreadable.start);
    let observation = edge.observer.observe(next, { isFresh: true });
    expect(observation).toMatchObject({
      kind: "unknown",
      reason: "leader identity observation budget exceeded",
    });
    expect(edge.observer.observe(retired, { isFresh: true }).kind).toBe("known");
    edge.remove(retired.pid);
    for (let attempt = 0; attempt < CAPACITY && observation.kind !== "known"; attempt += 1) {
      observation = edge.observer.observe(next, { isFresh: true });
    }
    expect(observation.kind).toBe("known");
    expect(edge.observer.observe(retired).kind).toBe("unknown");
  },
  TEST_MS,
);
