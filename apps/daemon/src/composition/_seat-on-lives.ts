import { createProcessSignalsMemory, type ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import type { SpawnedSeat } from "#features/seats/seat-service-deps.port.ts";
import { createSeatWorld, type SeatWorld, type SeatWorldOptions, spawnRequest } from "./_seat-world.ts";

/** A terminal seat `lab-1`, and the memory host it runs on, where each process the launcher starts is a life of its pid. */
interface SeatOnLives {
  readonly world: SeatWorld;
  readonly lives: ProcessSignalsMemory;
  readonly seat: SpawnedSeat;
}

async function seatOnLives(options: Pick<SeatWorldOptions, "isCapping" | "maxSeats">): Promise<SeatOnLives> {
  const lives = createProcessSignalsMemory();
  const world = createSeatWorld({ ...options, lives });
  const seat = await world.spawned(spawnRequest("lab-1"));
  return { world, lives, seat };
}

/** Whether the seat is still listed. */
function isListed({ world, seat }: SeatOnLives): boolean {
  return world.seats.list().some((row) => row.seat === seat.seat);
}

export type { SeatOnLives };
export { isListed, seatOnLives };
