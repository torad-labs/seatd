import { expect, test } from "bun:test";
import { createProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import { REFUSAL_REASON } from "@seatd/protocol/error-codes";
import type { PipeSpawnArguments } from "@seatd/protocol/verb-pipe-seat";
import { readPipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import { takeLine } from "#features/seats/_pipe-take.ts";
import { createFirstLaunchBypass } from "#features/seats/first-launch-bypass.service.ts";
import { pipeVerbs } from "#features/seats/seat-pipe-verbs.handler.ts";
import { SEAT, settle, started } from "./_pipe-seat-world.ts";
import { createSeatWorld, KEPT_CONNECTION, type SeatWorld, until } from "./_seat-world.ts";
import { runStopRetries } from "./_seats-fixtures.ts";
import { BACK_PID, betweenPrograms, NEXT_PID } from "./_switching-pipe-world.ts";

/*
 * A pipe seat asked for right after the one of its name was stopped, which has not been seen to end: the launcher is
 * given its plan once it has, instead of being told that the seat it follows still runs.
 */

/** Far below the time a launch waits for a seat that never ends. */
const LOOKED_AT_WITHIN_MS = 1000;

type PipeAnswer = ReturnType<ReturnType<typeof pipeVerbs>["pipeSpawn"]["run"]>;

/** What a launcher asks for `desk-1` with, over the verb: a new program, or one that runs already as `adopt`. */
function asks(
  world: SeatWorld,
  options: {
    readonly adopt?: PipeSpawnArguments["adopt"];
    readonly connectionLost?: AbortSignal;
  } = {},
): PipeAnswer {
  const firstLaunchBypass = createFirstLaunchBypass({ clock: world.clock, logger: world.logger });
  return pipeVerbs({ seats: world.seats, firstLaunchBypass }).pipeSpawn.run({
    connectionLost: options.connectionLost ?? KEPT_CONNECTION,
    principal: { kind: "host" },
    args: {
      provider: "/usr/bin/claude",
      workDir: "/home/op/project",
      seat: SEAT,
      extraArgs: [],
      adopt: options.adopt,
      hostSession: undefined,
    },
  });
}

/** The reason a launcher's ask was refused with. */
async function refusalOf(answer: PipeAnswer): Promise<string> {
  const answered = await answer;
  if (answered.kind !== "refused") {
    throw new Error("the launcher got a plan");
  }
  return answered.failure.reason;
}

/** The token of the plan a launcher's ask was answered with. */
async function tokenOf(answer: PipeAnswer): Promise<string> {
  const answered = await answer;
  if (answered.kind !== "reply") {
    throw new Error("the launcher was refused");
  }
  const plan = readPipeSpawnResult(answered.result);
  if (!plan.ok) {
    throw new Error("the answer is no plan");
  }
  return plan.value.token;
}

test("a pipe seat asked for right after a stop gets its plan once the stopped one has ended", async () => {
  const world = createSeatWorld({ isCapping: true });
  const pipe = await started(world);
  expect((await world.seats.kill(SEAT)).ok).toBe(true);
  expect(world.seats.isAlive(SEAT)).toBe(true);

  const asked = asks(world);
  const exited = {
    token: pipe.plan.token,
    event: { kind: "exited", exit: { code: undefined, signal: "SIGKILL" } },
  } as const;
  world.seats.pipes.report(SEAT, exited);
  // A launcher says its program's exit again when the first word of it may have been lost.
  world.seats.pipes.report(SEAT, exited);

  const answer = await asked;
  expect(answer).toMatchObject({ kind: "reply", result: { seat: SEAT } });
  expect(answer.kind === "reply" && answer.result).not.toMatchObject({ token: pipe.plan.token });
  await until(() => world.seats.isNameHeld(SEAT));
});

test("a pipe seat whose killed program is gone gives its plan at once, though its launcher never says so", async () => {
  const world = createSeatWorld({ isCapping: true, lives: createProcessSignalsMemory() });
  const pipe = await started(world);
  await world.seats.kill(SEAT);
  expect(world.seats.isAlive(SEAT)).toBe(true);
  const answer = await asks(world);
  expect(answer).toMatchObject({ kind: "reply", result: { seat: SEAT } });
  expect(answer.kind === "reply" && answer.result).not.toMatchObject({ token: pipe.plan.token });
});

test("a pipe launch that waits already gets its plan soon after the killed program is gone, told or not", async () => {
  const seat = await betweenPrograms();
  const { world, lives } = seat;
  await world.seats.kill(SEAT);
  await seat.startsUnendable(NEXT_PID);
  let answered = false;
  const asked = asks(world).finally(() => {
    answered = true;
  });
  await settle();
  expect(answered).toBe(false);
  lives.end(NEXT_PID);
  world.clock.advance(LOOKED_AT_WITHIN_MS);
  await settle();
  // The stop of its scope failed while it ran, and is tried once more.
  await runStopRetries(world, 2);
  expect(await asked).toMatchObject({ kind: "reply", result: { seat: SEAT } });
});

test("a pipe launch that waits is refused once its seat is stopped again, or its launcher is gone", async () => {
  const connection = new AbortController();
  const ends: readonly { readonly reason: string; by(world: SeatWorld): Promise<unknown> }[] = [
    {
      reason: REFUSAL_REASON.stoppedWhileWaiting,
      by: (world: SeatWorld): Promise<unknown> => world.seats.kill(SEAT),
    },
    { reason: "the caller disconnected", by: (): Promise<void> => Promise.resolve(connection.abort()) },
  ];
  for (const { reason, by } of ends) {
    const world = createSeatWorld({ isCapping: true });
    const { plan } = await started(world);
    await world.seats.kill(SEAT);
    const asked = asks(world, { connectionLost: connection.signal });
    await settle();
    await by(world);
    const exit = { code: undefined, signal: "SIGKILL" };
    world.seats.pipes.report(SEAT, { token: plan.token, event: { kind: "exited", exit } });
    world.seats.pipes.report(SEAT, { token: plan.token, event: { kind: "exited", exit } });
    expect(await refusalOf(asked)).toContain(reason);
    expect(world.seats.isNameHeld(SEAT), reason).toBe(false);
  }
});

test("a launcher that registers its next program for a killed seat is answered at once, and that program ended", async () => {
  const seat = await betweenPrograms({ isConnected: false });
  const { world, pipe } = seat;
  await world.seats.kill(SEAT);
  const startedAt = world.clock.now();
  world.scopes.seedSurvivor(pipe.scope);
  world.pids.run(NEXT_PID);
  const answer = await asks(world, { adopt: { pid: NEXT_PID, scope: pipe.scope, token: pipe.plan.token } });
  expect(answer.kind).toBe("reply");
  expect(world.clock.now()).toBe(startedAt);
  await settle();
  expect(seat.isRunning(NEXT_PID)).toBe(false);
});

test("a launcher that registers again for a killed seat leaves the launch that waits for its name a conversation of its own", async () => {
  for (const isConnected of [false, true]) {
    const seat = await betweenPrograms({ isConnected });
    const { world, pipe } = seat;
    const { inputs } = world.seats.pipes;
    await world.seats.kill(SEAT);
    const waiting = asks(world);
    await settle();
    world.scopes.seedSurvivor(pipe.scope);
    world.pids.run(NEXT_PID);
    // It switched its program twice with no seatd, and cleared the conversation in between.
    const adopt = {
      pid: NEXT_PID,
      scope: pipe.scope,
      token: pipe.plan.token,
      replacement: 2,
      conversationSince: 1,
    };
    expect(await refusalOf(asks(world, { adopt }))).toContain(REFUSAL_REASON.seatKilled);
    await settle();
    expect(seat.isRunning(NEXT_PID)).toBe(false);
    world.clock.advance(LOOKED_AT_WITHIN_MS);

    const token = await tokenOf(waiting);
    expect(token).not.toBe(pipe.plan.token);
    world.pids.run(BACK_PID);
    world.seats.pipes.report(SEAT, { token, event: { kind: "started", pid: BACK_PID } });
    await until(() => inputs.sessionOf(SEAT) !== undefined);
    expect(inputs.targetSnapshot(SEAT)).toEqual({ target: undefined, generation: 0, isPending: false });
    const target = { childId: "child-new" };
    const asked = takeLine(inputs, { seat: SEAT, token, written: undefined, ...target, replacement: 0 });
    inputs.offer(SEAT, "{}", { session: inputs.sessionOf(SEAT), target }).catch(reportError);
    expect(await asked).toMatchObject({ ok: true, value: { line: "{}" } });
  }
});
