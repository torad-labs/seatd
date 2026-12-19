import { expect, test } from "bun:test";
import { PIPE_HOLD_MS } from "#features/seats/seat-pipe-input.service.ts";
import { SEAT, settle, started } from "./_pipe-seat-world.ts";
import { createSeatWorld } from "./_seat-world.ts";

/*
 * The target book across replacements and re-registrations: a replacement never leaves an old child pinnable, a
 * changed pid retires the target it replaced, a targetless poll is released when a replacement reports in, and a
 * legacy launcher's targetless poll is accepted once the replacement is over.
 */

const TARGET_A = { childId: "child-a", cancelScope: "scope-a" };
const TARGET_B = { childId: "child-b", cancelScope: "scope-b" };
const TARGET_C = { childId: "child-c", cancelScope: "scope-c" };
const B_PID = 7200;
const C_PID = 7201;
const LINE = '{"type":"user","message":{"role":"user","content":"after the switch"}}';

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

function reportReplaced(
  world: ReturnType<typeof createSeatWorld>,
  token: string,
  pid: number,
  replacement?: number,
): void {
  world.pids.run(pid);
  const reported = world.seats.pipes.report(SEAT, {
    token,
    event: { kind: "replaced", pid },
    replacement,
  });
  if (!reported.ok) {
    throw new Error(reported.error);
  }
}

function takeInput(
  world: ReturnType<typeof createSeatWorld>,
  token: string,
  target: { readonly childId?: string; readonly cancelScope?: string },
  replacement?: number,
): ReturnType<ReturnType<typeof createSeatWorld>["seats"]["pipes"]["inputs"]["takeInput"]> {
  return world.seats.pipes.inputs.takeInput(SEAT, {
    token,
    written: undefined,
    ...target,
    replacement,
  });
}

test("a changed-pid re-registration without replacing retires the target it replaced", async () => {
  const world = createSeatWorld({ isCapping: true });
  const seat = await started(world);
  const { inputs } = world.seats.pipes;
  const { token } = seat.plan;
  const askA = takeInput(world, token, TARGET_A, 0);
  expect(inputs.target(SEAT)).toEqual(TARGET_A);
  world.clock.advance(PIPE_HOLD_MS);
  expect(await askA).toEqual({ ok: true, value: { next: undefined } });

  reportReplacing(world, token, 1);
  world.scopes.takeLeader(seat.scope);
  reportReplaced(world, token, B_PID, 1);
  const askB = takeInput(world, token, TARGET_B, 1);
  expect(inputs.target(SEAT)).toEqual(TARGET_B);
  world.clock.advance(PIPE_HOLD_MS);
  expect(await askB).toEqual({ ok: true, value: { next: undefined } });

  world.pids.run(C_PID);
  const again = await world.seats.pipes.again({
    requester: { kind: "host" },
    seat: SEAT,
    pid: C_PID,
    scope: seat.scope,
    token,
  });
  expect(again.ok).toBe(true);
  expect(inputs.isTargetPending(SEAT)).toBe(true);
  expect(inputs.target(SEAT)).toBeUndefined();
  expect(await takeInput(world, token, TARGET_B, 1)).toEqual({ ok: true, value: { next: undefined } });
  expect(inputs.isTargetPending(SEAT)).toBe(true);

  const askC = takeInput(world, token, TARGET_C, 1);
  expect(inputs.target(SEAT)).toEqual(TARGET_C);
  expect(inputs.isTargetPending(SEAT)).toBe(false);
  world.clock.advance(PIPE_HOLD_MS);
  expect(await askC).toEqual({ ok: true, value: { next: undefined } });
});

test("a targetless poll held during a replacement is released when the replacement reports in", async () => {
  const world = createSeatWorld({ isCapping: true });
  const seat = await started(world);
  const { inputs } = world.seats.pipes;
  const { token } = seat.plan;
  reportReplacing(world, token, 1);
  let answer: Awaited<ReturnType<typeof takeInput>> | undefined;
  let failure: unknown;
  const poll = takeInput(world, token, {});
  void poll.then(
    (value) => {
      answer = value;
    },
    (error: unknown) => {
      failure = error;
    },
  );
  await settle();
  expect(failure).toBeUndefined();
  expect(answer).toBeUndefined();
  expect(inputs.isTargetPending(SEAT)).toBe(true);

  world.scopes.takeLeader(seat.scope);
  reportReplaced(world, token, B_PID, 1);
  await settle();
  expect(failure).toBeUndefined();
  expect(answer).toEqual({ ok: true, value: { next: undefined } });
  expect(inputs.isTargetPending(SEAT)).toBe(true);
});

test("a legacy targetless poll after replacement accepts a line instead of staying blocked", async () => {
  const world = createSeatWorld({ isCapping: true });
  const seat = await started(world);
  const { inputs } = world.seats.pipes;
  const { token } = seat.plan;
  const oldAsk = takeInput(world, token, TARGET_A);
  reportReplacing(world, token);
  expect(await oldAsk).toEqual({ ok: true, value: { next: undefined } });
  world.scopes.takeLeader(seat.scope);
  reportReplaced(world, token, B_PID);
  expect(inputs.isTargetPending(SEAT)).toBe(true);

  const poll = takeInput(world, token, {});
  expect(inputs.isTargetPending(SEAT)).toBe(false);
  expect(inputs.target(SEAT)).toBeUndefined();
  const offered = inputs.offer(SEAT, LINE, {
    session: inputs.sessionOf(SEAT),
    target: inputs.target(SEAT),
  });
  const taken = await poll;
  if (!taken.ok || taken.value.next === undefined) {
    throw new Error("the launcher was handed no line");
  }
  expect(taken.value.next.line).toBe(LINE);
  const acking = inputs.takeInput(SEAT, {
    token,
    written: taken.value.next.id,
  });
  expect(await offered).toEqual({ kind: "written" });
  world.clock.advance(PIPE_HOLD_MS);
  expect(await acking).toEqual({ ok: true, value: { next: undefined } });
});

test("a second adoption retires the fresh target of the first before it asks", async () => {
  const world = createSeatWorld({ isCapping: true });
  const seat = await started(world);
  const { inputs } = world.seats.pipes;
  const { token } = seat.plan;
  world.scopes.takeLeader(seat.scope);
  world.pids.run(B_PID);
  world.pids.run(C_PID);

  const askA = takeInput(world, token, TARGET_A, 0);
  expect(inputs.target(SEAT)).toEqual(TARGET_A);
  world.clock.advance(PIPE_HOLD_MS);
  expect(await askA).toEqual({ ok: true, value: { next: undefined } });

  const adoptedB = await world.seats.pipes.again({
    requester: { kind: "host" },
    seat: SEAT,
    pid: B_PID,
    scope: seat.scope,
    token,
    replacement: 1,
  });
  expect(adoptedB.ok).toBe(true);
  expect(inputs.targetSnapshot(SEAT)).toEqual({ target: undefined, generation: 1, isPending: true });

  const askB = takeInput(world, token, TARGET_B, 1);
  expect(inputs.target(SEAT)).toEqual(TARGET_B);
  world.clock.advance(PIPE_HOLD_MS);
  expect(await askB).toEqual({ ok: true, value: { next: undefined } });

  const adoptedC = await world.seats.pipes.again({
    requester: { kind: "host" },
    seat: SEAT,
    pid: C_PID,
    scope: seat.scope,
    token,
    replacement: 2,
  });
  expect(adoptedC.ok).toBe(true);
  expect(inputs.targetSnapshot(SEAT)).toEqual({ target: undefined, generation: 2, isPending: true });
  expect(await takeInput(world, token, TARGET_B, 1)).toEqual({ ok: true, value: { next: undefined } });

  const askC = takeInput(world, token, TARGET_C, 2);
  expect(inputs.target(SEAT)).toEqual(TARGET_C);
  expect(inputs.isTargetPending(SEAT)).toBe(false);
  world.clock.advance(PIPE_HOLD_MS);
  expect(await askC).toEqual({ ok: true, value: { next: undefined } });
});
