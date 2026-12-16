import type { MemoryProcess } from "#features/seats/seat-launcher.memory.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { type SeatWorld, until } from "./_seat-world.ts";

/*
 * What the seat tests share about the seat's input turn: holding it as a closed-loop submit would, and reading what a
 * process's terminal was written.
 */

const decoder = new TextDecoder();

function textOf(chunks: readonly Uint8Array[]): string[] {
  return chunks.map((chunk) => decoder.decode(chunk));
}

function typedInto(seatProcess: MemoryProcess): string[] {
  return textOf(seatProcess.written);
}

/** A seat's input turn that is held, as a closed-loop submit holds it, from once it started until `release`. */
interface HeldTurn {
  release(): void;
  readonly ended: Promise<void>;
}

async function holdTurn(world: SeatWorld, seat: SeatName): Promise<HeldTurn> {
  const gate = Promise.withResolvers<void>();
  let hasStarted = false;
  const ended = world.seatInput.exclusive(seat, () => {
    hasStarted = true;
    return gate.promise;
  });
  await until(() => hasStarted);
  return { release: () => gate.resolve(), ended };
}

export { holdTurn, textOf, typedInto };
