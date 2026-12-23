import { describe, expect, test } from "bun:test";
import type { Result } from "#kernel/result.ts";
import type { ScopeLeader, ScopeUsage, ScopeUse } from "./scope-usage.port.ts";

/*
 * What every ScopeUsage promises (.dev/plans/macos-support, milestone 04), stated once and run against each
 * implementation: the memory one everywhere, Linux's where a user manager can start real scopes. A
 * world starts a program in a scope of its own and hands back its leader, without the suite knowing how.
 */

/** The memory the suite's holding program holds: 64 MiB. */
const HELD_BYTES = 67_108_864;

/** What the world's program does in its scope: hold `HELD_BYTES`, keep a CPU busy, or start one child and wait. */
type UsageProgram = "holds" | "busy" | "withChild";

interface UsageWorld {
  readonly usage: ScopeUsage;
  /** Starts the program in a fresh scope, and answers its leader once the program has started what it starts. */
  start(program: UsageProgram): Promise<ScopeLeader>;
  /** A running process named with a scope it is not in. */
  stranger(): Promise<ScopeLeader>;
  /** Lets a moment pass, in which a busy program uses CPU. */
  pass(): Promise<void>;
  end(): Promise<void>;
}

async function inWorld(
  makeWorld: () => UsageWorld,
  body: (world: UsageWorld) => Promise<void>,
): Promise<void> {
  const world = makeWorld();
  try {
    await body(world);
  } finally {
    await world.end();
  }
}

function used(read: Result<ScopeUse, string>): ScopeUse {
  if (!read.ok) {
    throw new Error(`the scope's use could not be read: ${read.error}`);
  }
  return read.value;
}

/** Registers the contract's tests for one implementation; each test makes a fresh world with `makeWorld`. */
function scopeUsageContract(name: string, makeWorld: () => UsageWorld): void {
  describe(`ScopeUsage: ${name}`, () => {
    test("usage follows each live scope, never a foreign leader between samples", () =>
      inWorld(makeWorld, async (world: UsageWorld) => {
        const holder = await world.start("holds");
        const family = await world.start("withChild");
        const busy = await world.start("busy");
        const before = used(await world.usage.read(busy));
        const foreign = await world.usage.read(await world.stranger());
        expect(foreign.ok).toBe(false);
        expect(!foreign.ok && foreign.error.length > 0).toBe(true);
        const memory = used(await world.usage.read(holder));
        expect(memory.memoryBytes).toBeGreaterThanOrEqual(HELD_BYTES);
        // A loaded host takes its own time to start the child and to give the busy one a turn.
        let tasks: number;
        let after: typeof before;
        do {
          await world.pass();
          ({ tasks } = used(await world.usage.read(family)));
          after = used(await world.usage.read(busy));
        } while (tasks < 2 || after.cpuUsec <= before.cpuUsec);
        expect(tasks).toBeGreaterThanOrEqual(2);
        expect(after.cpuUsec).toBeGreaterThan(before.cpuUsec);
        expect(after.cpuUserUsec + after.cpuSystemUsec).toBeLessThanOrEqual(after.cpuUsec + 1);
        expect(used(await world.usage.read(holder)).memoryBytes).toBeGreaterThanOrEqual(HELD_BYTES);
      }));
  });
}

export type { UsageProgram, UsageWorld };
export { HELD_BYTES, scopeUsageContract };
