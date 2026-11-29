import { expect, test } from "bun:test";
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
