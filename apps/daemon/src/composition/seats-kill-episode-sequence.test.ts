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

const OWNED: Backend = {
  name: "an owned scope",
  isBinding: true,
  isScoped: true,
  world: () => createSeatWorld({ isCapping: true }),
  prepare: (): void => undefined,
};
const CONFIRMED: Backend = {
  name: "a process handle the holder confirms",
  isBinding: true,
  isScoped: false,
  world: () => createSeatWorld(),
  prepare: (): void => undefined,
};
const UNCONFIRMED: Backend = {
  name: "a process handle that cannot confirm",
  isBinding: false,
  isScoped: false,
  world: () => createSeatWorld(),
  prepare: (process: MemoryProcess): void => {
    process.stopExact = (): Promise<boolean> => Promise.resolve(false);
  },
};
const PLACEMENT: Backend = {
  name: "containment whose processes can leave",
  isBinding: false,
  isScoped: true,
  world: () => createSeatWorld({ isCapping: true, capabilities: NO_CAP_HELD }),
  prepare: (): void => undefined,
};

for (const [scoped, byHandle] of [
  [OWNED, CONFIRMED],
  [PLACEMENT, UNCONFIRMED],
] as const) {
  test(`${scoped.name} and ${byHandle.name} agree on every Stop verdict for the same episode histories`, async () => {
    const total: Reached = { stoppedLive: 0, staleWhileReplaced: 0, neverIssued: 0 };
    for (const seed of SEEDS) {
      const fromScope = await runSequence(scoped, seed);
      const fromHandle = await runSequence(byHandle, seed);
      expect(fromScope.violations, `${scoped.name}, seed ${seed}`).toEqual([]);
      expect(fromHandle.violations, `${byHandle.name}, seed ${seed}`).toEqual([]);
      expect(fromScope.verdicts, `seed ${seed}`).toEqual(fromHandle.verdicts);
      expect(fromScope.reached, `seed ${seed}`).toEqual(fromHandle.reached);
      total.stoppedLive += fromScope.reached.stoppedLive;
      total.staleWhileReplaced += fromScope.reached.staleWhileReplaced;
      total.neverIssued += fromScope.reached.neverIssued;
    }
    expect(total.stoppedLive).toBeGreaterThan(0);
    expect(total.staleWhileReplaced).toBeGreaterThan(0);
    expect(total.neverIssued).toBeGreaterThan(0);
  });
}
