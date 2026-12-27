import { createProcessSignalsMemory, type ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import type { SpawnedSeat } from "#features/seats/seat.service.ts";
import type { SeatExit } from "#features/seats/seat.types.ts";
import type { PipeEvent } from "#features/seats/seat-pipe-launch.port.ts";
import type { ScopeStopOutcome } from "#features/seats/seat-scopes.port.ts";
import type { Principal } from "#kernel/principal.ts";
import type { Result } from "#kernel/result.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import { CALLER_PID, type Planned, SEAT, settle, started } from "./_pipe-seat-world.ts";
import { createSeatWorld, exitsHeard, type SeatWorld } from "./_seat-world.ts";

/*
 * A pipe seat `desk-1` whose launcher switches its program (docs/architecture.md section 2.1), over a host in memory: it says
 * so, ends the program, starts the next one in a scope of the same name and says which process that is. The launcher is
 * no part of the seat, so it goes on whatever the daemon does with the seat meanwhile.
 */

/** The program a switch starts, and the one the launcher goes back to when that one ends before it took the switch. */
const NEXT_PID = 7300;
const BACK_PID = 7400;
const HOST: Principal = { kind: "host" };
const CONNECTED = { isConnected: true };

interface Switching {
  readonly world: SeatWorld;
  readonly lives: ProcessSignalsMemory;
  readonly pipe: Planned & { readonly spawned: SpawnedSeat };
  exits(): readonly SeatExit[];
  report(event: PipeEvent): Result<void, string>;
  /** The launcher says it is switching, and its running program `pid` ends. */
  leaves(pid: number): Result<void, string>;
  /** The launcher starts the program `pid` in the seat's scope, which the host makes again, and says so. */
  starts(pid: number): Promise<Result<void, string>>;
  /** The same, with a program the daemon cannot end: it left the scope, and becomes another user's once reported. */
  startsUnendable(pid: number): Promise<Result<void, string>>;
  /** The launcher starts the program `pid` with no connection to say so on, and registers it once it has one again. */
  registers(pid: number): Promise<Result<unknown, string>>;
  isRunning(pid: number): boolean;
}

/**
 * The pipe seat in the middle of a switch, its launcher connected and the ceiling its own: the program it began with has
 * ended, and the next is still to start. A launcher that is not connected lost its connection first, so the daemon was
 * told nothing of the switch.
 */
async function betweenPrograms({ isConnected }: { isConnected: boolean } = CONNECTED): Promise<Switching> {
  const lives = createProcessSignalsMemory();
  const world = createSeatWorld({ isCapping: true, lives, maxSeats: 1 });
  const connection = new AbortController();
  const connectionLost = connection.signal;
  const pipe = await started(world, { connectionLost });
  const watched = world.watch(SEAT);
  const report = (event: PipeEvent): Result<void, string> =>
    world.seats.pipes.report(SEAT, { token: pipe.plan.token, event, connectionLost });
  const run = (pid: number): void => {
    world.scopes.seedSurvivor(pipe.scope);
    world.pids.run(pid);
  };
  const leaves = (pid: number): Result<void, string> => {
    const answer = report({ kind: "replacing" });
    lives.end(pid);
    return answer;
  };
  if (isConnected) {
    leaves(CALLER_PID);
  } else {
    connection.abort();
    lives.end(CALLER_PID);
  }
  return {
    world,
    lives,
    pipe,
    exits: () => exitsHeard(watched),
    report,
    leaves,
    starts: async (pid: number): Promise<Result<void, string>> => {
      run(pid);
      const answer = report({ kind: "replaced", pid });
      await settle();
      return answer;
    },
    startsUnendable: async (pid: number): Promise<Result<void, string>> => {
      run(pid);
      world.scopes.loseLeader(pipe.scope);
      const answer = report({ kind: "replaced", pid });
      lives.disown(pid);
      await settle();
      return answer;
    },
    registers: async (pid: number): Promise<Result<unknown, string>> => {
      run(pid);
      const { pipes } = world.seats;
      const { scope, plan } = pipe;
      const registration = { requester: HOST, seat: SEAT, pid, scope, token: plan.token };
      let answer: Result<unknown, string>;
      if (pipes.holds(registration)) {
        answer = await pipes.again(registration);
      } else {
        answer = await pipes.adopt(registration);
      }
      await settle();
      return answer;
    },
    isRunning: (pid: number): boolean => lives.lifeOf(pid).kind === "known",
  };
}

/**
 * Holds back the answer of a stop of a scope, the `nth` asked from here, until `answer` is called, as a slow host does.
 * Given `finds`, the stop looks into the scope only then, as one by signals may, and ends that program with the rest.
 */
function holdStop(
  { scopes }: SeatWorld,
  { nth = 1, finds }: { readonly nth?: number; readonly finds?: number | undefined } = {},
): { answer(): Promise<void> } {
  const held = Promise.withResolvers<void>();
  const { stop } = scopes;
  let asked = 0;
  scopes.stop = async (scope: ScopeName, leader?: number): Promise<ScopeStopOutcome> => {
    asked += 1;
    if (asked !== nth) {
      return await stop(scope, leader);
    }
    if (finds !== undefined) {
      await held.promise;
      return await stop(scope, finds);
    }
    const outcome = await stop(scope, leader);
    await held.promise;
    return outcome;
  };
  return {
    answer: async (): Promise<void> => {
      held.resolve();
      await settle();
    },
  };
}

export type { Switching };
export { BACK_PID, betweenPrograms, holdStop, NEXT_PID };
