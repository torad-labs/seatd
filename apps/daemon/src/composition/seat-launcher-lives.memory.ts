import type { ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import type { ExactProcess } from "@seatd/host/process-signals.port";
import type {
  ProcessSpawnFailure,
  ProcessSpec,
  SeatLauncher,
  SeatProcess,
} from "#features/seats/seat-launcher.port.ts";
import type { Result } from "#kernel/result.ts";

/*
 * The host's processes behind a seat world's launcher: each process it starts is a life of its pid on the memory
 * host from its start until its exit, as the kernel numbers the processes a terminal starts. A test ends a life
 * unheard, and gives its pid to another, on that host.
 */

/** The host's processes, as the world's launcher runs them. */
type WorldLives = Pick<ProcessSignalsMemory, "run" | "end" | "lifeOf">;

/** Ends `life` on the host, unless the host gave its pid to another life since. */
function endLife(lives: WorldLives, life: ExactProcess): void {
  const now = lives.lifeOf(life.pid);
  if (now.kind === "known" && now.value.start === life.start) {
    lives.end(life.pid);
  }
}

/** The launcher, each of whose processes runs as a life of its pid on `lives` until it exits; without lives, itself. */
function launchingOn(launcher: SeatLauncher, lives: WorldLives | undefined): SeatLauncher {
  if (lives === undefined) {
    return launcher;
  }
  return {
    spawn: async (spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>> => {
      const launched = await launcher.spawn(spec);
      if (launched.ok) {
        const life = lives.run(launched.value.pid);
        const end = (): void => endLife(lives, life);
        launched.value.exited.then(end, end);
      }
      return launched;
    },
  };
}

export { launchingOn };
