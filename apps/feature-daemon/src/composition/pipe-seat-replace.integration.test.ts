import { expect, test } from "bun:test";
import { PIPE_HOLD_MS } from "#features/seats/seat-pipe-input.service.ts";
import { PIPE_REPLACE_GRACE_MS } from "#features/seats/seat-pipe-process.service.ts";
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

function reportReplacing(
  world: ReturnType<typeof createSeatWorld>,
  token: string,
  replacement?: number,
): void {
  const reported = world.seats.pipes.report(SEAT, {
    token,
    event: { kind: "replacing" },
    replacement,
  });
  if (!reported.ok) {
    throw new Error(reported.error);
  }
}

function takeInput(
  world: ReturnType<typeof createSeatWorld>,
  token: string,
  target: { readonly childId: string; readonly cancelScope: string },
  extra: { readonly written?: string; readonly replacement?: number } = {},
): ReturnType<ReturnType<typeof createSeatWorld>["seats"]["pipes"]["inputs"]["takeInput"]> {
  return world.seats.pipes.inputs.takeInput(SEAT, {
    token,
    written: extra.written,
    ...target,
    replacement: extra.replacement,
  });
}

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

test("a replacement retires the old ask and waits for a fresh target before pinning lines", async () => {
  const OldTarget = { childId: "child-old", cancelScope: "scope-old" };
  const NewTarget = { childId: "child-new", cancelScope: "scope-new" };
  const Line = '{"type":"user","message":{"role":"user","content":"after the switch"}}';
  const world = createSeatWorld({ isCapping: true });
  const seat = await started(world);
  const { inputs } = world.seats.pipes;
  const { token } = seat.plan;
  const oldAsk = takeInput(world, token, OldTarget);
  expect(inputs.target(SEAT)).toEqual(OldTarget);
  expect(inputs.isTargetPending(SEAT)).toBe(false);
  reportReplacing(world, token, 1);
  expect(await oldAsk).toEqual({ ok: true, value: { next: undefined } });
  expect(inputs.target(SEAT)).toBeUndefined();
  expect(inputs.isTargetPending(SEAT)).toBe(true);
  expect(
    await inputs.offer(SEAT, Line, { session: inputs.sessionOf(SEAT), target: OldTarget }),
  ).toMatchObject({ kind: "notTaken", reason: "the seat's program is being replaced" });

  world.pids.run(REPLACED_PID);
  world.scopes.takeLeader(seat.scope);
  expect(
    world.seats.pipes.report(SEAT, {
      token,
      event: { kind: "replaced", pid: REPLACED_PID },
      replacement: 1,
    }).ok,
  ).toBe(true);
  expect(inputs.target(SEAT)).toBeUndefined();
  expect(inputs.isTargetPending(SEAT)).toBe(true);
  // An older generation's ask arriving after the replacement report pins nothing.
  expect(await takeInput(world, token, OldTarget, { replacement: 0 })).toEqual({
    ok: true,
    value: { next: undefined },
  });
  expect(inputs.target(SEAT)).toBeUndefined();
  const newAsk = takeInput(world, token, NewTarget, { replacement: 1 });
  expect(inputs.target(SEAT)).toEqual(NewTarget);
  expect(inputs.isTargetPending(SEAT)).toBe(false);
  const offered = inputs.offer(SEAT, Line, { session: inputs.sessionOf(SEAT), target: inputs.target(SEAT) });
  const taken = await newAsk;
  if (!taken.ok || taken.value.next === undefined) {
    throw new Error("the launcher was handed no line");
  }
  expect(taken.value.next).toMatchObject({ line: Line, isPinned: true });
  const acking = takeInput(world, token, NewTarget, { written: taken.value.next.id, replacement: 1 });
  expect(await offered).toEqual({ kind: "written" });
  world.clock.advance(PIPE_HOLD_MS);
  expect(await acking).toEqual({ ok: true, value: { next: undefined } });
  expect(inputs.target(SEAT)).toEqual(NewTarget);
});

test("a delayed ask from before a legacy replacement cannot restore its old target", async () => {
  const OldTarget = { childId: "legacy-old", cancelScope: "legacy-old-scope" };
  const NewTarget = { childId: "legacy-new", cancelScope: "legacy-new-scope" };
  const world = createSeatWorld({ isCapping: true });
  const seat = await started(world);
  const { inputs } = world.seats.pipes;
  const { token } = seat.plan;
  const oldAsk = inputs.takeInput(SEAT, { token, written: undefined, ...OldTarget });
  expect(inputs.target(SEAT)).toEqual(OldTarget);
  expect(world.seats.pipes.report(SEAT, { token, event: { kind: "replacing" } }).ok).toBe(true);
  expect(await oldAsk).toEqual({ ok: true, value: { next: undefined } });
  expect(inputs.isTargetPending(SEAT)).toBe(true);
  world.pids.run(REPLACED_PID);
  world.scopes.takeLeader(seat.scope);
  expect(world.seats.pipes.report(SEAT, { token, event: { kind: "replaced", pid: REPLACED_PID } }).ok).toBe(
    true,
  );
  expect(inputs.isTargetPending(SEAT)).toBe(true);
  expect(await inputs.takeInput(SEAT, { token, written: undefined, ...OldTarget })).toEqual({
    ok: true,
    value: { next: undefined },
  });
  expect(inputs.target(SEAT)).toBeUndefined();
  const newAsk = inputs.takeInput(SEAT, { token, written: undefined, ...NewTarget });
  expect(inputs.target(SEAT)).toEqual(NewTarget);
  expect(inputs.isTargetPending(SEAT)).toBe(false);
  world.clock.advance(PIPE_HOLD_MS);
  expect(await newAsk).toEqual({ ok: true, value: { next: undefined } });
});

test("a replacement grace expiry makes the surviving program pinnable again", async () => {
  const OldTarget = { childId: "survivor", cancelScope: "survivor-scope" };
  const world = createSeatWorld({ isCapping: true });
  const seat = await started(world);
  const { inputs } = world.seats.pipes;
  const { token } = seat.plan;
  const firstAsk = inputs.takeInput(SEAT, { token, written: undefined, ...OldTarget });
  expect(world.seats.pipes.report(SEAT, { token, event: { kind: "replacing" }, replacement: 1 }).ok).toBe(
    true,
  );
  expect(await firstAsk).toEqual({ ok: true, value: { next: undefined } });
  expect(inputs.isTargetPending(SEAT)).toBe(true);
  world.clock.advance(PIPE_REPLACE_GRACE_MS);
  expect(inputs.isTargetPending(SEAT)).toBe(false);
  expect(inputs.target(SEAT)).toEqual(OldTarget);
  const askAgain = inputs.takeInput(SEAT, { token, written: undefined, ...OldTarget, replacement: 1 });
  world.clock.advance(PIPE_HOLD_MS);
  expect(await askAgain).toEqual({ ok: true, value: { next: undefined } });
});

test("registering the same pid again clears an unfinished replacement", async () => {
  const OldTarget = { childId: "same-pid", cancelScope: "same-pid-scope" };
  const world = createSeatWorld({ isCapping: true });
  const seat = await started(world);
  const { inputs } = world.seats.pipes;
  const { token } = seat.plan;
  const firstAsk = inputs.takeInput(SEAT, { token, written: undefined, ...OldTarget });
  expect(world.seats.pipes.report(SEAT, { token, event: { kind: "replacing" }, replacement: 1 }).ok).toBe(
    true,
  );
  expect(await firstAsk).toEqual({ ok: true, value: { next: undefined } });
  expect(inputs.isTargetPending(SEAT)).toBe(true);
  const again = await world.seats.pipes.again({
    requester: { kind: "host" },
    seat: SEAT,
    pid: CALLER_PID,
    scope: seat.scope,
    token,
  });
  expect(again.ok).toBe(true);
  expect(inputs.isTargetPending(SEAT)).toBe(false);
  expect(inputs.target(SEAT)).toEqual(OldTarget);
  world.clock.advance(PIPE_HOLD_MS);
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
