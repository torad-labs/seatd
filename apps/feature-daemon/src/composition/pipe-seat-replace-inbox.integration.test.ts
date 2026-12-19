import { expect, test } from "bun:test";
import { listenerOf, message } from "#features/messaging/_turn-queue-world.ts";
import { createTurnInboxRepositoryMemory } from "#features/messaging/turn-inbox.repository.memory.ts";
import { PIPE_HOLD_MS } from "#features/seats/seat-pipe-input.service.ts";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import { pipeInboxOf, type Rig, WORDS, withRig } from "./_pipe-inbox-rig.ts";
import { SEAT } from "./_pipe-seat-world.ts";

/*
 * A pipe inbox message belongs to the child its replacement generation named. A message admitted while a fresh
 * target is awaited binds to that generation's target when it asks, never to a later replacement's child, and is
 * refused when its generation was replaced before it named one.
 */

const TARGET_A = { childId: "child-a", cancelScope: "scope-a" };
const TARGET_B = { childId: "child-b", cancelScope: "scope-b" };
const TARGET_C = { childId: "child-c", cancelScope: "scope-c" };
const FIRST_REPLACED_PID = 7200;
const SECOND_REPLACED_PID = 7201;

function reportReplacing(rig: Rig, replacement: number): void {
  const reported = rig.again.next.seats.pipes.report(SEAT, {
    token: rig.token,
    event: { kind: "replacing" },
    replacement,
  });
  if (!reported.ok) {
    throw new Error(reported.error);
  }
}

function reportReplaced(rig: Rig, pid: number, replacement: number): void {
  rig.again.next.pids.run(pid);
  const reported = rig.again.next.seats.pipes.report(SEAT, {
    token: rig.token,
    event: { kind: "replaced", pid },
    replacement,
  });
  if (!reported.ok) {
    throw new Error(reported.error);
  }
}

function askLauncher(
  rig: Rig,
  target: PipeTarget,
  options: { readonly written?: string; readonly replacement?: number },
): ReturnType<Rig["again"]["next"]["seats"]["pipes"]["inputs"]["take"]> {
  return rig.again.next.seats.pipes.inputs.take(SEAT, {
    token: rig.token,
    written: options.written,
    ...target,
    replacement: options.replacement,
  });
}

test("a message admitted while a target is pending waits for that generation's fresh target", async () => {
  await withRig(async (rig) => {
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    reportReplacing(rig, 1);
    reportReplaced(rig, FIRST_REPLACED_PID, 1);
    inbox.queue.receive(message("m1", WORDS), caller);
    await inbox.settle();
    expect(caller.receiptsOf("m1")).toEqual(["accepted"]);

    const asking = askLauncher(rig, TARGET_B, { replacement: 1 });
    const sending = inbox.tick();
    const taken = await asking;
    if (!taken.ok || taken.value === undefined) {
      throw new Error("the launcher was handed no line");
    }
    expect(taken.value).toMatchObject({ line: expect.stringContaining(WORDS), isPinned: true });
    const acking = askLauncher(rig, TARGET_B, { written: taken.value.id, replacement: 1 });
    await sending;
    rig.again.next.clock.advance(PIPE_HOLD_MS);
    expect(await acking).toEqual({ ok: true, value: undefined });
  });
});

test("a message whose generation named B is refused rather than reaching a later child C", async () => {
  await withRig(async (rig) => {
    const { inputs } = rig.again.next.seats.pipes;
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    const askA = inputs.take(SEAT, { token: rig.token, written: undefined, ...TARGET_A });
    reportReplacing(rig, 1);
    expect(await askA).toEqual({ ok: true, value: undefined });
    inbox.queue.receive(message("m1", WORDS), caller);
    await inbox.settle();
    expect(caller.receiptsOf("m1")).toEqual(["accepted"]);
    reportReplaced(rig, FIRST_REPLACED_PID, 1);
    const askB = askLauncher(rig, TARGET_B, { replacement: 1 });

    reportReplacing(rig, 2);
    expect(await askB).toEqual({ ok: true, value: undefined });
    reportReplaced(rig, SECOND_REPLACED_PID, 2);
    const askC = askLauncher(rig, TARGET_C, { replacement: 2 });
    await inbox.tick();
    expect(caller.heard.at(-1)).toMatchObject({
      id: "m1",
      receipt: "refused",
      reason: "entry-failed",
      detail: expect.stringContaining("original pipe program was replaced"),
    });
    rig.again.next.clock.advance(PIPE_HOLD_MS);
    expect(await askC).toEqual({ ok: true, value: undefined });
  });
});

test("a delayed targetless poll after the replacement report does not clear the pending fresh target", async () => {
  await withRig(async (rig) => {
    const { inputs } = rig.again.next.seats.pipes;
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    reportReplacing(rig, 1);
    reportReplaced(rig, FIRST_REPLACED_PID, 1);
    inbox.queue.receive(message("m1", WORDS), caller);
    await inbox.settle();
    expect(caller.receiptsOf("m1")).toEqual(["accepted"]);

    const latePoll = inputs.take(SEAT, { token: rig.token, written: undefined, replacement: 1 });
    expect(inputs.isTargetPending(SEAT)).toBe(true);
    const asking = askLauncher(rig, TARGET_B, { replacement: 1 });
    expect(await latePoll).toEqual({ ok: true, value: undefined });
    const sending = inbox.tick();
    const taken = await asking;
    if (!taken.ok || taken.value === undefined) {
      throw new Error("the launcher was handed no line");
    }
    expect(taken.value).toMatchObject({ line: expect.stringContaining(WORDS), isPinned: true });
    const acking = askLauncher(rig, TARGET_B, { written: taken.value.id, replacement: 1 });
    await sending;
    rig.again.next.clock.advance(PIPE_HOLD_MS);
    expect(await acking).toEqual({ ok: true, value: undefined });
  });
});

test("a recovered message keeps the generation it waited for and is refused when that generation is replaced", async () => {
  await withRig(async (rig) => {
    const repo = createTurnInboxRepositoryMemory();
    reportReplacing(rig, 1);
    reportReplaced(rig, FIRST_REPLACED_PID, 1);
    const first = pipeInboxOf(rig, () => "uuid-first", { inbox: repo });
    const caller = listenerOf();
    first.queue.receive(message("m1", WORDS), caller);
    await first.settle();
    expect(caller.receiptsOf("m1")).toEqual(["accepted"]);
    const rows = repo.openOf(SEAT);
    expect(rows[0]?.seam).toMatchObject({ kind: "pipe", targetGeneration: 1 });

    const second = pipeInboxOf(rig, () => "uuid-second", { inbox: repo, waiting: rows });
    reportReplacing(rig, 2);
    reportReplaced(rig, SECOND_REPLACED_PID, 2);
    const askC = askLauncher(rig, TARGET_C, { replacement: 2 });
    await second.tick();
    const settled = repo.find(SEAT, "m1");
    expect(settled?.stage).toBe("final");
    expect(settled?.answers.join("\n")).toContain("original pipe program was replaced");
    rig.again.next.clock.advance(PIPE_HOLD_MS);
    expect(await askC).toEqual({ ok: true, value: undefined });
  });
});

test("an adopted process waits for its own fresh target and receives the message pinned to it", async () => {
  await withRig(async (rig) => {
    const { inputs } = rig.again.next.seats.pipes;
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    reportReplacing(rig, 1);
    reportReplaced(rig, FIRST_REPLACED_PID, 1);
    const askB = askLauncher(rig, TARGET_B, { replacement: 1 });
    expect(inputs.target(SEAT)).toEqual(TARGET_B);

    rig.again.next.pids.run(SECOND_REPLACED_PID);
    rig.again.next.scopes.takeLeader(rig.scope);
    const adopted = await rig.again.next.seats.pipes.again({
      requester: { kind: "host" },
      seat: SEAT,
      pid: SECOND_REPLACED_PID,
      scope: rig.scope,
      token: rig.token,
      replacement: 2,
    });
    expect(adopted.ok).toBe(true);
    expect(await askB).toEqual({ ok: true, value: undefined });
    expect(inputs.targetSnapshot(SEAT)).toEqual({ target: undefined, generation: 2, isPending: true });

    inbox.queue.receive(message("m1", WORDS), caller);
    await inbox.settle();
    expect(caller.receiptsOf("m1")).toEqual(["accepted"]);

    const asking = askLauncher(rig, TARGET_C, { replacement: 2 });
    const sending = inbox.tick();
    const taken = await asking;
    if (!taken.ok || taken.value === undefined) {
      throw new Error("the launcher was handed no line");
    }
    expect(taken.value).toMatchObject({ line: expect.stringContaining(WORDS), isPinned: true });
    const acking = askLauncher(rig, TARGET_C, { written: taken.value.id, replacement: 2 });
    await sending;
    rig.again.next.clock.advance(PIPE_HOLD_MS);
    expect(await acking).toEqual({ ok: true, value: undefined });
  });
});

test("a message admitted before the first poll after a restart reaches the surviving replacement pinned", async () => {
  await withRig(
    async (rig) => {
      const { inputs } = rig.again.next.seats.pipes;
      expect(inputs.targetSnapshot(SEAT)).toEqual({ target: undefined, generation: 1, isPending: true });
      const inbox = pipeInboxOf(rig);
      const caller = listenerOf();
      inbox.queue.receive(message("m1", WORDS), caller);
      await inbox.settle();
      expect(caller.receiptsOf("m1")).toEqual(["accepted"]);

      const asking = askLauncher(rig, TARGET_B, { replacement: 1 });
      const sending = inbox.tick();
      const taken = await asking;
      if (!taken.ok || taken.value === undefined) {
        throw new Error("the launcher was handed no line");
      }
      expect(taken.value).toMatchObject({ line: expect.stringContaining(WORDS), isPinned: true });
      const acking = askLauncher(rig, TARGET_B, { written: taken.value.id, replacement: 1 });
      await sending;
      rig.again.next.clock.advance(PIPE_HOLD_MS);
      expect(await acking).toEqual({ ok: true, value: undefined });
    },
    async (world, seat) => {
      const { inputs } = world.seats.pipes;
      const { token } = seat.plan;
      world.scopes.takeLeader(seat.scope);
      const askA = inputs.take(SEAT, { token, written: undefined, ...TARGET_A, replacement: 0 });
      expect(inputs.target(SEAT)).toEqual(TARGET_A);
      const replacing = world.seats.pipes.report(SEAT, {
        token,
        event: { kind: "replacing" },
        replacement: 1,
      });
      if (!replacing.ok) {
        throw new Error(replacing.error);
      }
      expect(await askA).toEqual({ ok: true, value: undefined });
      world.pids.run(FIRST_REPLACED_PID);
      const replaced = world.seats.pipes.report(SEAT, {
        token,
        event: { kind: "replaced", pid: FIRST_REPLACED_PID },
        replacement: 1,
      });
      if (!replaced.ok) {
        throw new Error(replaced.error);
      }
      const askB = inputs.take(SEAT, { token, written: undefined, ...TARGET_B, replacement: 1 });
      expect(inputs.target(SEAT)).toEqual(TARGET_B);
      world.clock.advance(PIPE_HOLD_MS);
      expect(await askB).toEqual({ ok: true, value: undefined });
    },
  );
});
