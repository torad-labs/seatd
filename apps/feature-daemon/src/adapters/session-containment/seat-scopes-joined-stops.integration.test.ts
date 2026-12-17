import { expect, setDefaultTimeout, test } from "bun:test";
import type { ScopeWorld } from "#features/seats/seat-scopes.contract.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { sessionScopeWorld } from "./_session-worlds.ts";

/*
 * Two stops of one scope at once, one naming the leader and one not, in either order, end the host's own shell seat
 * and everything it started, as one stop that names the leader does. On macOS that shell's environment is hidden, so
 * the leader the daemon names is the only way to find it: a stop that joined one without it would leave it running.
 */

/** Two stops that wait out their timeout on a loaded host. */
const JOINED_TEST_MS = 30_000;

setDefaultTimeout(JOINED_TEST_MS);

/** Which of the two stops is asked first. */
type Order = "leader second" | "leader first";

/** Whether every process the seat started is gone after two stops of its scope asked at once in `order`. */
async function goneAfterTwoStops(world: ScopeWorld, order: Order): Promise<boolean[]> {
  const seat = parseSeatName("joined-stops");
  if (!seat.ok) {
    throw new Error("bad seat name joined-stops");
  }
  const launch = world.scopes.prepare(seat.value, {});
  if (launch === undefined) {
    throw new Error("no launch for joined-stops");
  }
  const started = await world.start(launch, { kind: "system" });
  type Answer = ReturnType<ScopeWorld["scopes"]["stop"]>;
  const withLeader = (): Answer => world.scopes.stop(launch.scope, started.leader);
  const without = (): Answer => world.scopes.stop(launch.scope);
  if (order === "leader second") {
    await Promise.all([without(), withLeader()]);
  } else {
    await Promise.all([withLeader(), without()]);
  }
  const pids = [started.leader, started.child, ...(started.strays ?? [])];
  return await Promise.all(pids.map((pid) => world.isGone(pid)));
}

for (const order of ["leader second", "leader first"] satisfies Order[]) {
  test(`two stops of a scope at once, the ${order}, end the seat's leader and all it started`, async () => {
    const world = sessionScopeWorld();
    try {
      const gone = await goneAfterTwoStops(world, order);
      expect(gone).toEqual(gone.map(() => true));
    } finally {
      await world.end();
    }
  });
}
