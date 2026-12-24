import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatCore } from "./seat-core.service.ts";
import { leadersBeside } from "./seat-leader-stop.service.ts";
import { type PipeLeader, stopLeader, watchOf } from "./seat-pipe-leader.service.ts";

/*
 * The launches of pipe seats that were killed (32-pipe-seats.md). A pipe seat's caller runs outside the seat, so a kill
 * does not reach it. One killed between two programs, as in the middle of a model switch, starts the next one whatever
 * became of the seat, and only then says so. While the daemon still holds the seat, its kill ends that program too
 * (`seat-lifecycle-scope.machine.ts`). Once the seat is gone its name may be another seat's, and only the launch's
 * token says whose the program is, so the token is kept and the program is ended here.
 */

/** How many killed launches are remembered, the newest: far more than are between two programs at once. */
const MAX_KILLED_LAUNCHES = 1024;

/** A program a caller started, and the token of the launch it started it under. */
interface StartedProgram {
  readonly seat: SeatName;
  readonly pid: number;
  readonly token: string;
}

interface KilledLaunches {
  /** Whether the seat of this name now was killed, and is held until its program has ended. */
  isKilled(seat: SeatName): boolean;
  /** Remembers the launch of a seat that lets its process go, when that seat was killed. */
  released(seat: SeatName, token: string): void;
  /** Ends a program started under a killed launch, and answers why it is refused; undefined for any other launch's. */
  refusalOf(program: StartedProgram): string | undefined;
}

/** Ends a program no seat holds, with what it started. Nothing waits for that end, so the log tells one that may run on. */
function endLeftover(core: SeatCore, leader: PipeLeader): void {
  const { logger, pids } = core.deps;
  const told = (reason: string): void => {
    const { seat, pid } = leader;
    logger.warn("a program started for a killed pipe seat may still run", { seat, pid, reason });
  };
  const host = { logger, pids };
  void stopLeader(host, watchOf(host, leader), leadersBeside(core)).then(
    (outcome) => {
      if (outcome === "failed") {
        told("its stop failed");
      }
    },
    (error: unknown) => told(String(error)),
  );
}

function createKilledLaunches(core: SeatCore): KilledLaunches {
  const tokens = new Set<string>();
  const isKilled = (seat: SeatName): boolean => core.deps.registry.get(seat)?.isKillRequested === true;
  return {
    isKilled,
    released: (seat: SeatName, token: string): void => {
      if (!isKilled(seat)) {
        return;
      }
      tokens.add(token);
      const [oldest] = tokens;
      if (tokens.size > MAX_KILLED_LAUNCHES && oldest !== undefined) {
        tokens.delete(oldest);
      }
    },
    refusalOf: ({ seat, pid, token }: StartedProgram): string | undefined => {
      if (!tokens.has(token)) {
        return undefined;
      }
      endLeftover(core, { seat, pid, scope: undefined });
      return `pipe seat ${seat} was killed, so a program started for it since is ended`;
    },
  };
}

export type { KilledLaunches };
export { createKilledLaunches };
