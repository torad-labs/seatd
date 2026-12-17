import type { ProcessFact, Read } from "./process-facts.port.ts";
import type { WorldChildKind as ChildKind, ProcessWorld, WorldChild } from "./process-world.types.ts";

/* How each test of the ProcessFacts suite (process-facts.contract.ts) runs in a world of its own. */

/** One test's world, and how it starts the children it ends when the test does. */
interface Run {
  readonly world: ProcessWorld;
  start(kind: ChildKind): Promise<WorldChild>;
}

/** The fact a read knew, failing the test when it knew none. */
function known(read: Read<ProcessFact>): ProcessFact {
  if (read.kind !== "known") {
    throw new Error(`expected a known fact, read ${JSON.stringify(read)}`);
  }
  return read.value;
}

/**
 * Runs one test in a world of its own and ends every child it started, however the test ends. Integration tests run
 * concurrently (bunfig.toml), so nothing is shared between two tests.
 */
async function inWorld(makeWorld: () => ProcessWorld, body: (run: Run) => Promise<void>): Promise<void> {
  const world = makeWorld();
  const children: WorldChild[] = [];
  try {
    await body({
      world,
      start: async (kind: ChildKind): Promise<WorldChild> => {
        const child = await world.child(kind);
        children.push(child);
        return child;
      },
    });
  } finally {
    await Promise.all(children.map((child) => child.end()));
  }
}

export type { Run };
export { inWorld, known };
