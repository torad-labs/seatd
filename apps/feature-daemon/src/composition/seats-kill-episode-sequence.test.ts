import { expect, test } from "bun:test";
import type { MemoryProcess } from "#features/seats/seat-launcher.memory.ts";
import { NO_CAP_HELD } from "#features/seats/seat-scopes.memory.ts";
import { createSeatWorld } from "./_seat-world.ts";
import { type Backend, type Reached, runSequence } from "./_seats-kill-episode-sequence.ts";

/*
 * The Stop of one episode, driven by generated sequences of starts, exits and Stops over synthetic processes: the host
 * is in memory, every process is a recorder that sees only what it is sent, and no real process or scope is touched
 * (`_seats-kill-episode-sequence.ts` holds the model). Where the backend binds a Stop to the invocation (an owned
 * scope, or a process handle the holder confirms), a Stop of the live episode is delivered to that invocation alone,
 * and a Stop of an ended, replaced or never-issued episode sends nothing anywhere. Where it cannot bind (a handle that
 * does not confirm, or containment whose processes can leave, as a host that groups by placement variable has), every
 * Stop is refused and nothing is sent: a refusal is the right answer there, never a kill by seat name or by pid.
 */

const SEED_COUNT = 6;
const SEED_BASE = 48_611;
const SEED_STRIDE = 1_299_709;
const SEEDS = Array.from({ length: SEED_COUNT }, (_, index) => SEED_BASE + index * SEED_STRIDE);

const BACKENDS: readonly Backend[] = [
  {
    name: "an owned scope",
    isBinding: true,
    isScoped: true,
    world: () => createSeatWorld({ isCapping: true }),
    prepare: (): void => undefined,
  },
  {
    name: "a process handle the holder confirms",
    isBinding: true,
    isScoped: false,
    world: () => createSeatWorld(),
    prepare: (): void => undefined,
  },
  {
    name: "a process handle that cannot confirm",
    isBinding: false,
    isScoped: false,
    world: () => createSeatWorld(),
    prepare: (process: MemoryProcess): void => {
      process.stopExact = (): Promise<boolean> => Promise.resolve(false);
    },
  },
  {
    name: "containment whose processes can leave",
    isBinding: false,
    isScoped: true,
    world: () => createSeatWorld({ isCapping: true, capabilities: NO_CAP_HELD }),
    prepare: (): void => undefined,
  },
];

for (const backend of BACKENDS) {
  test(`over ${backend.name}, each Stop sends to the invocation it names or is refused, across ${SEEDS.length} generated sequences`, async () => {
    const violations: string[] = [];
    const total: Reached = { stoppedLive: 0, staleWhileReplaced: 0, neverIssued: 0 };
    for (const seed of SEEDS) {
      const outcome = await runSequence(backend, seed);
      violations.push(...outcome.violations.map((difference) => `seed ${seed}: ${difference}`));
      total.stoppedLive += outcome.reached.stoppedLive;
      total.staleWhileReplaced += outcome.reached.staleWhileReplaced;
      total.neverIssued += outcome.reached.neverIssued;
    }
    expect(violations).toEqual([]);
    // Sequences that never reached the cases would pass with nothing tested.
    expect(total.stoppedLive).toBeGreaterThan(0);
    expect(total.staleWhileReplaced).toBeGreaterThan(0);
    expect(total.neverIssued).toBeGreaterThan(0);
  });
}
