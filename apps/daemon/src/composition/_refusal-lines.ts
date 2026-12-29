import type { MemoryLogLine } from "@seatd/host/logger.memory";
import type { SeatWorld } from "./_seat-world.ts";

/* What a world's log says about refused spawns. */

const REFUSED = "a spawn was refused";
const HELD_BACK = "spawns were refused and their lines held back";

/** The refusal lines, whole: every line the log holds about refused spawns. */
function refusalLines(world: SeatWorld): readonly MemoryLogLine[] {
  return world.logger.lines().filter((line) => line.message === REFUSED || line.message === HELD_BACK);
}

function fieldsOf(world: SeatWorld): readonly unknown[] {
  return refusalLines(world).map((line) => line.fields);
}

export { fieldsOf, HELD_BACK, REFUSED, refusalLines };
