import type { SeatdClient } from "@seatd/client/seatd-client";

const FREE_MS = 30_000;
const POLL_MS = 50;

/**
 * Spawns a seat by a name that an ended one still holds: it is free once the scope of the ended one is known to be
 * empty, which is after its exit is seen. Any other refusal is given at once.
 */
async function spawnOnceFree(host: SeatdClient, seat: string): ReturnType<SeatdClient["spawn"]> {
  const quiet = { seat, provider: "/bin/sleep", extraArgs: ["60"] } as const;
  const until = Date.now() + FREE_MS;
  let spawned = await host.spawn(quiet);
  while (
    !spawned.ok &&
    spawned.error.kind === "refused" &&
    spawned.error.reason === `seat already spawned: ${seat}` &&
    Date.now() < until
  ) {
    await Bun.sleep(POLL_MS);
    spawned = await host.spawn(quiet);
  }
  return spawned;
}

export { spawnOnceFree };
