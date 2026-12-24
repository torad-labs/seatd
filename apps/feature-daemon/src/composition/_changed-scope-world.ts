import { createProcessSignalsMemory, type ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import type { SpawnedSeat } from "#features/seats/seat.service.ts";
import type { SeatExit } from "#features/seats/seat.types.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import {
  CALLER_PID,
  HOLDING,
  lookOnce,
  type Planned,
  RESTART,
  type RegisteredAgain,
  registeredWith,
  restartedOver,
  SEAT,
  started,
} from "./_pipe-seat-world.ts";
import { createSeatWorld, exitsHeard, type SeatWorld } from "./_seat-world.ts";

/*
 * What the tests of a seat whose program moved to another scope share (docs/architecture.md, "A program that changes
 * scope"): a pipe seat `desk-1` whose program moved while it runs, as `systemd-run --user --scope` moves the program it
 * becomes, over a host in memory, and the same seat registered with the next daemon.
 */

/** What stayed in the scope the program left: nothing, so the host collected the scope, or something it started. */
const LEFT_BEHIND = ["nothing", "something"] as const;

type LeftBehind = (typeof LEFT_BEHIND)[number];

/** Looks enough to have ended a leader never seen in its scope, when there was a time limit on that. */
const MANY_LOOKS = 20;

/** A pipe seat whose program moved, the host it runs on, and its launcher's connection. */
interface Moved {
  readonly world: SeatWorld;
  readonly lives: ProcessSignalsMemory;
  readonly pipe: Planned & { readonly spawned: SpawnedSeat };
  readonly launcher: AbortController;
  exits(): ReturnType<typeof exitsHeard>;
  /** The launcher reports how the program ended; whether the daemon took it. */
  report(exit: SeatExit): boolean;
}

/** The seat's program leaves its scope, which the host collects once nothing is left in it. */
async function move(world: SeatWorld, scope: ScopeName, leftBehind: LeftBehind): Promise<void> {
  world.scopes.loseLeader(scope);
  if (leftBehind === "nothing") {
    await world.scopes.stop(scope);
  }
}

/** The pipe seat, at a ceiling of `maxSeats`; `isStartUnread` where the host would not say what its program was. */
async function movedPipe(
  options: {
    readonly leftBehind?: LeftBehind;
    readonly maxSeats?: number;
    readonly isStartUnread?: boolean;
  } = {},
): Promise<Moved> {
  const { leftBehind = "nothing", maxSeats = 1 } = options;
  const lives = createProcessSignalsMemory();
  const world = createSeatWorld({ isCapping: true, holding: HOLDING, maxSeats, lives });
  const launcher = new AbortController();
  if (options.isStartUnread === true) {
    lives.obscure(CALLER_PID);
  }
  const pipe = await started(world, { connectionLost: launcher.signal });
  lives.reveal(CALLER_PID);
  const watched = world.watch(SEAT);
  await lookOnce(world);
  await move(world, pipe.scope, leftBehind);
  return {
    world,
    lives,
    pipe,
    launcher,
    exits: () => exitsHeard(watched),
    report: (exit: SeatExit): boolean =>
      world.seats.pipes.report(SEAT, { token: pipe.plan.token, event: { kind: "exited", exit } }).ok,
  };
}

/** The next daemon over the seat's host, which finds what stayed in the seat's scope there and its program elsewhere. */
async function nextDaemonOver(
  world: SeatWorld,
  pipe: Planned,
  leftBehind: LeftBehind = "nothing",
): Promise<SeatWorld> {
  const next = await restartedOver(
    world,
    RESTART,
    [pipe.scope].filter(() => leftBehind === "something"),
  );
  next.scopes.loseLeader(pipe.scope);
  return next;
}

/** The next daemon over the seat's host, once the seat's launcher registered its program again, as running with `pid`. */
async function registeredWithNext(
  world: SeatWorld,
  pipe: Planned,
  pid: number = CALLER_PID,
): Promise<RegisteredAgain> {
  return await registeredWith(await nextDaemonOver(world, pipe), { ...pipe, pid });
}

export type { Moved };
export { LEFT_BEHIND, MANY_LOOKS, move, movedPipe, nextDaemonOver, registeredWithNext };
