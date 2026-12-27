import { expect, test } from "bun:test";
import { listenerOf, message } from "#features/messaging/_turn-queue-world.ts";
import { PIPE_GONE_AFTER_MS, PIPE_HOLD_MS } from "#features/seats/seat-pipe-input.service.ts";
import type { PipeLineOut } from "#features/seats/seat-pipe-input.types.ts";
import { PIPE_FIRST_TARGET_WAIT_MS } from "#features/seats/seat-pipe-input-targets.service.ts";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import { pipeInboxOf, type Rig, WORDS, withRig } from "./_pipe-inbox-rig.ts";
import { SEAT } from "./_pipe-seat-world.ts";

/*
 * A pipe inbox message across adoptions: the launcher's replacement generation is carried into adoption, a fresh
 * target from that generation survives it, and a message awaiting a fresh target is held while its launcher is silent.
 */

const TARGET_A = { childId: "child-a", cancelScope: "scope-a" };
const TARGET_B = { childId: "child-b", cancelScope: "scope-b" };
const TARGET_C = { childId: "child-c", cancelScope: "scope-c" };
const FIRST_REPLACED_PID = 7200;
const SECOND_REPLACED_PID = 7201;
const LAUNCHER_GONE_WAIT_MS = 30_000;
const REPLACING_ELAPSED_MS = 9000;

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

/** The line the launcher's ask was answered with. */
function lineIn(answer: Awaited<ReturnType<typeof askLauncher>>): PipeLineOut {
  if (!answer.ok || answer.value === undefined) {
    throw new Error("the launcher was handed no line");
  }
  return answer.value;
}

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
    const taken = lineIn(await asking);
    expect(taken).toMatchObject({ line: expect.stringContaining(WORDS), isPinned: true });
    const acking = askLauncher(rig, TARGET_C, { written: taken.id, replacement: 2 });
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
      const taken = lineIn(await asking);
      expect(taken).toMatchObject({ line: expect.stringContaining(WORDS), isPinned: true });
      const acking = askLauncher(rig, TARGET_B, { written: taken.id, replacement: 1 });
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

test("a fresh target asked before its generation's adoption is preserved by the adoption", async () => {
  await withRig(async (rig) => {
    const { inputs } = rig.again.next.seats.pipes;
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    const askA = askLauncher(rig, TARGET_A, { replacement: 0 });
    expect(inputs.target(SEAT)).toEqual(TARGET_A);
    rig.again.next.clock.advance(PIPE_HOLD_MS);
    expect(await askA).toEqual({ ok: true, value: undefined });

    const askB = askLauncher(rig, TARGET_B, { replacement: 1 });
    expect(inputs.targetSnapshot(SEAT)).toEqual({ target: TARGET_B, generation: 1, isPending: false });
    rig.again.next.pids.run(FIRST_REPLACED_PID);
    rig.again.next.scopes.takeLeader(rig.scope);
    const adopted = await rig.again.next.seats.pipes.again({
      requester: { kind: "host" },
      seat: SEAT,
      pid: FIRST_REPLACED_PID,
      scope: rig.scope,
      token: rig.token,
      replacement: 1,
    });
    expect(adopted.ok).toBe(true);
    expect(inputs.targetSnapshot(SEAT)).toEqual({ target: TARGET_B, generation: 1, isPending: false });

    inbox.queue.receive(message("m1", WORDS), caller);
    const sending = inbox.tick();
    const taken = lineIn(await askB);
    expect(taken).toMatchObject({ line: expect.stringContaining(WORDS), isPinned: true });
    const acking = askLauncher(rig, TARGET_B, { written: taken.id, replacement: 1 });
    await sending;
    rig.again.next.clock.advance(PIPE_HOLD_MS);
    expect(await acking).toEqual({ ok: true, value: undefined });
  });
});

test("a message waiting for a fresh target is held while its launcher is silent, and reaches it once it asks", async () => {
  for (const askAfterRestart of [true, false]) {
    await withRig(async (rig) => {
      const { inputs } = rig.again.next.seats.pipes;
      let expectedTarget: PipeTarget | undefined;
      if (askAfterRestart) {
        const askA = askLauncher(rig, TARGET_A, { replacement: 0 });
        rig.again.next.clock.advance(PIPE_HOLD_MS);
        await askA;
        expectedTarget = TARGET_A;
      }
      expect(inputs.target(SEAT)).toEqual(expectedTarget);
      reportReplacing(rig, 1);
      reportReplaced(rig, FIRST_REPLACED_PID, 1);
      const inbox = pipeInboxOf(rig);
      const caller = listenerOf();
      inbox.queue.receive(message("m1", WORDS), caller);
      await inbox.settle();
      expect(caller.receiptsOf("m1")).toEqual(["accepted"]);

      rig.again.next.clock.advance(LAUNCHER_GONE_WAIT_MS);
      await inbox.tick();
      await inbox.tick();
      expect(caller.receiptsOf("m1")).toEqual(["accepted", "held"]);
      expect(caller.heard.at(-1)).toMatchObject({ id: "m1", reason: "launcher-not-asking" });

      const asking = askLauncher(rig, TARGET_B, { replacement: 1 });
      const sending = inbox.tick();
      const taken = lineIn(await asking);
      expect(taken).toMatchObject({ line: expect.stringContaining(WORDS), isPinned: true });
      const acking = askLauncher(rig, TARGET_B, { written: taken.id, replacement: 1 });
      await sending;
      rig.again.next.clock.advance(PIPE_HOLD_MS);
      expect(await acking).toEqual({ ok: true, value: undefined });
    });
  }
});

test("a previous child's stale poll does not shorten the new adoption's first-target wait", async () => {
  for (const elapsed of [PIPE_GONE_AFTER_MS - 1, PIPE_GONE_AFTER_MS + 1, LAUNCHER_GONE_WAIT_MS]) {
    await withRig(async (rig) => {
      const { inputs } = rig.again.next.seats.pipes;
      const lost = new AbortController();
      const askA = inputs.take(SEAT, {
        token: rig.token,
        written: undefined,
        ...TARGET_A,
        replacement: 0,
        connectionLost: lost.signal,
      });
      lost.abort();
      expect(await askA).toEqual({ ok: true, value: undefined });
      rig.again.next.clock.advance(elapsed);
      rig.again.next.pids.run(FIRST_REPLACED_PID);
      rig.again.next.scopes.takeLeader(rig.scope);
      const adopted = await rig.again.next.seats.pipes.again({
        requester: { kind: "host" },
        seat: SEAT,
        pid: FIRST_REPLACED_PID,
        scope: rig.scope,
        token: rig.token,
        replacement: 1,
        connectionLost: new AbortController().signal,
      });
      expect(adopted.ok).toBe(true);
      expect(inputs.launcherRefusal(SEAT)).toBeUndefined();

      const inbox = pipeInboxOf(rig);
      const caller = listenerOf();
      inbox.queue.receive(message("m1", WORDS), caller);
      await inbox.settle();
      expect(caller.receiptsOf("m1")).toEqual(["accepted"]);
      rig.again.next.clock.advance(1);
      const asking = askLauncher(rig, TARGET_B, { replacement: 1 });
      const sending = inbox.tick();
      const taken = lineIn(await asking);
      expect(taken).toMatchObject({ line: expect.stringContaining(WORDS), isPinned: true });
      const acking = askLauncher(rig, TARGET_B, { written: taken.id, replacement: 1 });
      await sending;
      rig.again.next.clock.advance(PIPE_HOLD_MS);
      expect(await acking).toEqual({ ok: true, value: undefined });
    });
  }
});

test("a message says it waits once the first target is late, counted from the completed replacement", async () => {
  await withRig(async (rig) => {
    const { inputs } = rig.again.next.seats.pipes;
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    reportReplacing(rig, 1);
    rig.again.next.clock.advance(REPLACING_ELAPSED_MS);
    reportReplaced(rig, FIRST_REPLACED_PID, 1);
    inbox.queue.receive(message("m1", WORDS), caller);
    await inbox.settle();
    expect(caller.receiptsOf("m1")).toEqual(["accepted"]);

    rig.again.next.clock.advance(PIPE_FIRST_TARGET_WAIT_MS - 1);
    expect(inputs.launcherRefusal(SEAT)).toBeUndefined();
    rig.again.next.clock.advance(1);
    expect(inputs.launcherRefusal(SEAT)?.failureKind).toBe("launcher-not-asking");
    inbox.queue.tick();
    await inbox.settle();
    expect(caller.heard.at(-1)).toMatchObject({ id: "m1", receipt: "held", reason: "launcher-not-asking" });
  });
});
