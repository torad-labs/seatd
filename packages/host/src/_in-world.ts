/** Runs one test in a world of its own and ends what it made, however the test ends. */
export async function inWorld<World extends { end(): Promise<void> | void }>(
  makeWorld: () => World,
  body: (world: World) => Promise<void>,
): Promise<void> {
  const world = makeWorld();
  try {
    await body(world);
  } finally {
    await world.end();
  }
}
