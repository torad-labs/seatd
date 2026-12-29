import type { SpawnedSeat, SpawnFailure } from "#features/seats/seat.service.ts";
import type { SeatHolding } from "#features/seats/seat-holding.port.ts";
import type { PipeInputs } from "#features/seats/seat-pipe-input.service.ts";
import type { PipePlan } from "#features/seats/seat-pipe-launch.port.ts";
import { PIPE_LIVENESS_POLL_MS } from "#features/seats/seat-pipes.service.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import { settle as settleTurns } from "#kernel/_settle.ts";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import { ok, type Result } from "#kernel/result.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createSeatWorld, type SeatWorld, spawnRequest } from "./_seat-world.ts";

/*
 * What the pipe seat tests share (docs/architecture.md): a pipe seat `desk-1` planned, or started by its caller, in a
 * world built as the daemon root builds one, and the looks for its leader the daemon takes on its timer.
 */

const SEAT = seatNamed("desk-1");
/** What `renamedPipe` calls it. */
const RENAMED = seatNamed("desk-reviews");
const CALLER_PID = 7100;
const CALLER_SECRET = "caller-secret";
/** Turns of the microtask queue enough for a look's reads of the scope and the pid to answer. */
const SETTLE_TURNS = 100;
/** How long the seat ran under the daemon that stopped, and how long no daemon ran before the next one began. */
interface Restart {
  readonly ranMs: number;
  readonly downMs: number;
}

/** Three hours, as a busy session runs across a release. */
const RAN_BEFORE_STOP_MS = 10_800_000;
const DOWN_FOR_MS = 60_000;
/** A restart of the daemon: three hours after the seat started, the next daemon beginning a minute on. */
const RESTART: Restart = { ranMs: RAN_BEFORE_STOP_MS, downMs: DOWN_FOR_MS };
/** How long a planned stop waits for its seats to settle before it hands them on. */
const HANDOVER_DEADLINE_MS = 5000;

/** A holder that takes nothing over and keeps whatever it is handed: a planned stop hands the seats on to it. */
const HOLDING: SeatHolding = {
  listen: (): void => undefined,
  takeOver: (): ReturnType<SeatHolding["takeOver"]> => Promise.resolve(ok([])),
  leave: (): void => undefined,
  checkpoint: (): void => undefined,
  detach: (): void => undefined,
  detachAndDrain: (): Promise<void> => Promise.resolve(),
};

interface Planned {
  readonly plan: PipePlan;
  /** The scope the plan starts the process in; the world caps every seat, so there is one. */
  readonly scope: ScopeName;
  readonly spawning: Promise<Result<SpawnedSeat, SpawnFailure>>;
}

/** What a pipe launch is asked with beyond the seat: the Claude Desktop session that started it, if one did. */
interface PipeAsk {
  readonly seat?: SeatName;
  readonly hostSession?: string;
}

/** A pipe launch of `desk-1`, or the seat asked for, whose plan is out and whose spawn waits for the caller's report. */
async function planned(world: SeatWorld, ask: PipeAsk = {}): Promise<Planned> {
  const { seat = SEAT, hostSession } = ask;
  const launch = world.seats.pipes.launch();
  const env = Object.fromEntries([["ANTHROPIC_AUTH_TOKEN", CALLER_SECRET]]);
  const spawning = world.seats.spawn(spawnRequest(seat, { env }), {
    external: { ...launch.external, hostSession },
  });
  const plan = await launch.planned;
  if (plan.scope === undefined) {
    throw new Error("a capped world planned a pipe seat with no scope");
  }
  return { plan, scope: plan.scope, spawning };
}

/** What a pipe seat is started with beyond its launch. */
interface StartAsk extends PipeAsk {
  readonly pid?: number;
  /** The process that started the caller's, where that matters. */
  readonly parent?: number;
  readonly connectionLost?: AbortSignal;
}

/** A pipe seat whose caller started its process, which the host runs, and said so on a connection, if one is given. */
async function started(
  world: SeatWorld,
  ask: StartAsk = {},
): Promise<Planned & { readonly spawned: SpawnedSeat }> {
  const { pid = CALLER_PID, parent, connectionLost } = ask;
  const pipe = await planned(world, ask);
  world.pids.run(pid, parent);
  const report = world.seats.pipes.report(pipe.plan.seat, {
    token: pipe.plan.token,
    event: { kind: "started", pid },
    connectionLost,
  });
  const answer = await pipe.spawning;
  if (!(report.ok && answer.ok)) {
    throw new Error("the pipe seat did not come up");
  }
  return { ...pipe, spawned: answer.value };
}

/** A pipe seat started in a world that caps no seat, so in no scope: the token its launcher carries, and the seat. */
async function startedUncapped(
  world: SeatWorld,
): Promise<{ readonly token: string; readonly spawned: SpawnedSeat }> {
  const launch = world.seats.pipes.launch();
  const spawning = world.seats.spawn(spawnRequest(SEAT), { external: launch.external });
  const { token } = await launch.planned;
  world.pids.run(CALLER_PID);
  world.seats.pipes.report(SEAT, { token, event: { kind: "started", pid: CALLER_PID } });
  const answer = await spawning;
  if (!answer.ok) {
    throw new Error("the uncapped pipe seat did not come up");
  }
  return { token, spawned: answer.value };
}

/** `desk-1` started by its caller and called `desk-reviews`, or the test fails with the refusal. */
async function renamedPipe(world: SeatWorld): ReturnType<typeof started> {
  const seat = await started(world);
  const renamed = world.seats.rename(SEAT, RENAMED);
  if (!renamed.ok) {
    throw new Error(`rename refused: ${JSON.stringify(renamed.error)}`);
  }
  return seat;
}

/** Each listed seat by the name it was launched under, with the name it is called by. */
function rows(world: SeatWorld): readonly (readonly [string, string])[] {
  return world.seats.list().map((row) => [row.seat, row.name] as const);
}

/** A pipe seat as a next daemon has it again: that daemon, and the seat its spawn answered with. */
interface RegisteredAgain {
  readonly next: SeatWorld;
  readonly spawned: SpawnedSeat;
}

/**
 * The daemon `world` runs `ranMs` more and stops as planned, handing its seats on; the next one starts over the same
 * disk `downMs` after and takes over what the holder kept, which is no pipe seat (docs/architecture.md). The
 * scopes in `survivors` outlived the daemon, as a pipe seat's does while its caller keeps the process.
 */
async function restartedOver(
  world: SeatWorld,
  times: Restart,
  survivors: readonly ScopeName[] = [],
): Promise<SeatWorld> {
  world.clock.advance(times.ranMs);
  await world.seats.drain({ deadlineMs: HANDOVER_DEADLINE_MS });
  const next = nextWorldOver(world);
  next.clock.advance(world.clock.now() + times.downMs - next.clock.now());
  for (const scope of survivors) {
    next.scopes.seedSurvivor(scope);
  }
  await next.seats.takeOver();
  return next;
}

/**
 * The world a next daemon runs in over `world`'s disk, stored renames, host and seat ceiling, before it takes anything
 * over.
 */
function nextWorldOver(world: SeatWorld): SeatWorld {
  return createSeatWorld({
    isCapping: true,
    holding: HOLDING,
    stores: () => world.stores,
    seatNames: world.seatNames,
    pids: world.pids,
    ...(world.lives !== undefined && { lives: world.lives }),
    ...(world.maxSeats !== undefined && { maxSeats: world.maxSeats }),
  });
}

/**
 * The seat's launcher registers the same process with the daemon `next` again, in the scope it runs in and under the
 * token it carries, with the pid the daemon before it last had for it (docs/architecture.md).
 */
async function registeredWith(
  next: SeatWorld,
  seat: Planned & { readonly pid: number },
  carried: { readonly replacement?: number; readonly conversationSince?: number } = {},
): Promise<RegisteredAgain> {
  const adopted = await next.seats.pipes.adopt({
    requester: { kind: "host" },
    seat: seat.plan.seat,
    pid: seat.pid,
    scope: seat.scope,
    token: seat.plan.token,
    ...carried,
  });
  if (!adopted.ok) {
    throw new Error(adopted.error);
  }
  const answer = await next.seats.spawn(spawnRequest(seat.plan.seat), { external: adopted.value.external });
  if (!answer.ok) {
    throw new Error("the pipe seat was not registered again");
  }
  return { next, spawned: answer.value };
}

/**
 * The daemon `world` stops as planned and the next one starts (`restartedOver`), and the seat's launcher registers the
 * same process with it again (`registeredWith`). The next daemon hands its seats on as this one did.
 */
async function registerAgain(
  world: SeatWorld,
  seat: Planned,
  times: Restart,
  replacement?: number,
): Promise<RegisteredAgain> {
  const pid = world.seats.summary(seat.plan.seat)?.pid ?? CALLER_PID;
  const generation = replacement ?? world.seats.pipes.inputs.targetSnapshot(seat.plan.seat).generation;
  const next = await restartedOver(world, times, [seat.scope]);
  return await registeredWith(next, { ...seat, pid }, { replacement: generation });
}

/** When the episode the spawn answered with opened, as the world's disk holds it; throws when it opened none. */
function episodeStartOf(world: SeatWorld, spawned: SpawnedSeat): number {
  let opened: number | undefined;
  if (spawned.episode !== undefined) {
    opened = world.episodes.get(spawned.episode)?.startedAt;
  }
  if (opened === undefined) {
    throw new Error("the spawn opened no episode");
  }
  return opened;
}

/** Lets the promise callbacks a look starts run to their end. */
function settle(): Promise<void> {
  return settleTurns(SETTLE_TURNS);
}

/** One look for the seat's leader, run to its end. */
async function lookOnce(world: SeatWorld): Promise<void> {
  world.clock.advance(PIPE_LIVENESS_POLL_MS);
  await settle();
}

async function looks(world: SeatWorld, count: number): Promise<void> {
  for (let look = 0; look < count; look += 1) {
    await lookOnce(world);
  }
}

/** The seat's launcher says it is about to replace the seat's program. */
function reportReplacing(world: SeatWorld, token: string, replacement?: number): void {
  const reported = world.seats.pipes.report(SEAT, {
    token,
    event: { kind: "replacing" },
    replacement,
  });
  if (!reported.ok) {
    throw new Error(reported.error);
  }
}

/** The seat's launcher asks for its next line, from the program `target` names. */
function takeInput(
  world: SeatWorld,
  token: string,
  target: PipeTarget,
  extra: { readonly written?: string; readonly replacement?: number } = {},
): ReturnType<PipeInputs["takeInput"]> {
  return world.seats.pipes.inputs.takeInput(SEAT, {
    token,
    written: extra.written,
    ...target,
    replacement: extra.replacement,
  });
}

export type { Planned, RegisteredAgain };
export {
  CALLER_PID,
  CALLER_SECRET,
  episodeStartOf,
  HANDOVER_DEADLINE_MS,
  HOLDING,
  lookOnce,
  looks,
  nextWorldOver,
  planned,
  RENAMED,
  RESTART,
  registerAgain,
  registeredWith,
  renamedPipe,
  reportReplacing,
  restartedOver,
  rows,
  SEAT,
  settle,
  started,
  startedUncapped,
  takeInput,
};
