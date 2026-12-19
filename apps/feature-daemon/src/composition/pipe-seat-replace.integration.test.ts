import { expect, test } from "bun:test";
import { PIPE_HOLD_MS } from "#features/seats/seat-pipe-input.service.ts";
import {
  CALLER_PID,
  episodeStartOf,
  HOLDING,
  lookOnce,
  RESTART,
  registerAgain,
  SEAT,
  settle,
  started,
} from "./_pipe-seat-world.ts";
import { createSeatWorld } from "./_seat-world.ts";
import { createSeatProcessReader } from "./fleet-bridges.ts";
import { sessionResolveSeatsOf } from "./session-resolve-bridge.ts";

/*
 * A pipe seat's program replaced under the seat (32-pipe-seats.md section 2.1): the launcher says `replacing` before it
 * ends the old program, so the seat's liveness look does not take the gap for its exit, then `replaced` with the new
 * pid. The seat, its episode and its name stay; the pid the transcript lookup and signals use moves to the new
 * program. The seat service, its episodes and the host's process table are the daemon's own; the clock is the world's.
 */

const REPLACED_PID = 7200;
const TOKEN_HEX_LENGTH = 64;

test("a replacement pauses the liveness look, then moves the seat's pid and episode pid to the new program", async () => {
  const world = createSeatWorld({ isCapping: true });
  const seat = await started(world);
  const opened = episodeStartOf(world, seat.spawned);
  expect(world.seats.summary(SEAT)?.pid).toBe(CALLER_PID);

  // The old program is gone from the scope before the daemon looks; without the pause its absence would end the seat.
  world.pids.end(CALLER_PID);
  world.scopes.loseLeader(seat.scope);
  expect(world.seats.pipes.report(SEAT, { token: seat.plan.token, event: { kind: "replacing" } })).toEqual({
    ok: true,
    value: undefined,
  });
  await lookOnce(world);
  expect(world.seats.isAlive(SEAT)).toBe(true);
  expect(world.seats.summary(SEAT)?.pid).toBe(CALLER_PID);

  // The new program runs in the same scope and the daemon hears its pid.
  world.pids.run(REPLACED_PID);
  world.scopes.takeLeader(seat.scope);
  expect(
    world.seats.pipes.report(SEAT, {
      token: seat.plan.token,
      event: { kind: "replaced", pid: REPLACED_PID },
    }),
  ).toEqual({ ok: true, value: undefined });
  expect(world.seats.summary(SEAT)?.pid).toBe(REPLACED_PID);
  if (seat.spawned.episode === undefined) {
    throw new Error("the spawn opened no episode");
  }
  expect(world.episodes.get(seat.spawned.episode)?.pid).toBe(REPLACED_PID);
  // The episode began when the launch's process did, and a replacement does not move it.
  expect(world.episodes.get(seat.spawned.episode)?.startedAt).toBe(opened);
  expect(sessionResolveSeatsOf({ seats: world.seats, sessions: undefined }).live()[0]?.run).toBe(opened);

  // The transcript lookup dates the seat's evidence by that episode, now at the replacement's pid.
  const process = createSeatProcessReader({ seats: world.seats, episodes: world.episodes })(SEAT);
  expect(process).toMatchObject({ pid: REPLACED_PID, startedAtMs: opened });

  // A signal goes to the program now running, never to the pid the old one had.
  world.seats.signal(SEAT, "SIGTERM");
  await settle();
  expect(world.pids.signals).toEqual([{ pid: REPLACED_PID, signal: "SIGTERM" }]);

  // The replacement's own end is the seat's.
  world.pids.end(REPLACED_PID);
  world.scopes.loseLeader(seat.scope);
  await lookOnce(world);
  expect(world.seats.isAlive(SEAT)).toBe(false);
});

test("a replacement unpins lines from the old program and ignores asks that name it meanwhile", async () => {
  const OldTarget = { childId: "child-old", cancelScope: "scope-old" };
  const NewTarget = { childId: "child-new", cancelScope: "scope-new" };
  const Line = '{"type":"user","message":{"role":"user","content":"after the switch"}}';
  const world = createSeatWorld({ isCapping: true });
  const seat = await started(world);
  const { inputs } = world.seats.pipes;
  const { token } = seat.plan;
  const oldAsk = inputs.takeInput(SEAT, { token, written: undefined, ...OldTarget });
  expect(inputs.target(SEAT)).toEqual(OldTarget);
  expect(world.seats.pipes.report(SEAT, { token, event: { kind: "replacing" } })).toEqual({
    ok: true,
    value: undefined,
  });
  expect(inputs.target(SEAT)).toBeUndefined();

  const offered = inputs.offer(SEAT, Line, {
    session: inputs.sessionOf(SEAT),
    target: inputs.target(SEAT),
  });
  const taken = await oldAsk;
  if (!taken.ok || taken.value.next === undefined) {
    throw new Error("the launcher was handed no line");
  }
  const line = taken.value.next;
  expect(line).toMatchObject({ line: Line });
  expect(line).not.toHaveProperty("isPinned");
  // An ask that still names the old child while replacing pins nothing.
  const acking = inputs.takeInput(SEAT, { token, written: line.id, ...OldTarget });
  expect(await offered).toEqual({ kind: "written" });
  expect(inputs.target(SEAT)).toBeUndefined();
  world.clock.advance(PIPE_HOLD_MS);
  expect(await acking).toEqual({ ok: true, value: { next: undefined } });

  world.pids.run(REPLACED_PID);
  world.scopes.takeLeader(seat.scope);
  expect(
    world.seats.pipes.report(SEAT, {
      token,
      event: { kind: "replaced", pid: REPLACED_PID },
    }),
  ).toEqual({ ok: true, value: undefined });
  expect(inputs.target(SEAT)).toBeUndefined();
  const newAsk = inputs.takeInput(SEAT, { token, written: undefined, ...NewTarget });
  expect(inputs.target(SEAT)).toEqual(NewTarget);
  world.clock.advance(PIPE_HOLD_MS);
  expect(await newAsk).toEqual({ ok: true, value: { next: undefined } });
});

test("a token that is not the seat's cannot replace its program", async () => {
  const world = createSeatWorld({ isCapping: true });
  await started(world);
  const refused = world.seats.pipes.report(SEAT, {
    token: "0".repeat(TOKEN_HEX_LENGTH),
    event: { kind: "replaced", pid: REPLACED_PID },
  });
  expect(refused.ok).toBe(false);
  expect(world.seats.summary(SEAT)?.pid).toBe(CALLER_PID);
});

test("a replaced pipe seat has the same exposed run after re-registration", async () => {
  const world = createSeatWorld({ isCapping: true, holding: HOLDING });
  const seat = await started(world);
  const before = sessionResolveSeatsOf({ seats: world.seats, sessions: undefined }).live()[0]?.run;
  expect(before).toBe(episodeStartOf(world, seat.spawned));
  world.pids.run(REPLACED_PID);
  world.scopes.takeLeader(seat.scope);
  expect(world.seats.pipes.report(SEAT, { token: seat.plan.token, event: { kind: "replacing" } }).ok).toBe(
    true,
  );
  expect(
    world.seats.pipes.report(SEAT, { token: seat.plan.token, event: { kind: "replaced", pid: REPLACED_PID } })
      .ok,
  ).toBe(true);

  const { next } = await registerAgain(world, seat, RESTART);
  expect(next.seats.summary(SEAT)?.pid).toBe(REPLACED_PID);
  expect(sessionResolveSeatsOf({ seats: next.seats, sessions: undefined }).live()[0]?.run).toBe(before);
});
