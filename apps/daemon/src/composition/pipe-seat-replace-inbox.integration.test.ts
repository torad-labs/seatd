import { expect, test } from "bun:test";
import { listenerOf, message } from "#features/messaging/_turn-queue-world.ts";
import { createTurnInboxRepositoryMemory } from "#features/messaging/turn-inbox.repository.memory.ts";
import { takeLine } from "#features/seats/_pipe-take.ts";
import { PIPE_HOLD_MS } from "#features/seats/seat-pipe-input.service.ts";
import { lineIn, pipeInboxOf, WORDS, withRig } from "./_pipe-inbox-rig.ts";
import {
  askLauncher,
  FIRST_REPLACED_PID,
  KEEPS,
  reportReplaced,
  reportReplacing,
  SECOND_REPLACED_PID,
  TARGET_A,
  TARGET_B,
  TARGET_C,
  takesMessage,
} from "./_pipe-replacing-launcher.ts";
import { SEAT } from "./_pipe-seat-world.ts";

/*
 * A pipe inbox message belongs to the conversation it was sent to. A message admitted while a fresh target is awaited
 * binds to that generation's target when it asks. It goes to a later replacement's child only when the launcher said
 * that replacement keeps the conversation, as a model switch does, and is refused otherwise, as after a clear.
 */

test("a message whose generation named B is refused rather than reaching a later child C", async () => {
  await withRig(async (rig) => {
    const { inputs } = rig.again.next.seats.pipes;
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    const askA = takeLine(inputs, { seat: SEAT, token: rig.token, written: undefined, ...TARGET_A });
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

test("a pending message waits through a delayed targetless poll for its generation's fresh target", async () => {
  await withRig(async (rig) => {
    const { inputs } = rig.again.next.seats.pipes;
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    reportReplacing(rig, 1);
    reportReplaced(rig, FIRST_REPLACED_PID, 1);
    inbox.queue.receive(message("m1", WORDS), caller);
    await inbox.settle();
    expect(caller.receiptsOf("m1")).toEqual(["accepted"]);

    const latePoll = takeLine(inputs, { seat: SEAT, token: rig.token, written: undefined, replacement: 1 });
    expect(inputs.isTargetPending(SEAT)).toBe(true);
    expect(await latePoll).toEqual({ ok: true, value: undefined });
    expect(inputs.isTargetPending(SEAT)).toBe(true);
    const asking = askLauncher(rig, TARGET_B, { replacement: 1 });
    const sending = inbox.tick();
    const taken = lineIn(await asking);
    expect(taken).toMatchObject({ line: expect.stringContaining(WORDS), isPinned: true });
    const acking = askLauncher(rig, TARGET_B, { written: taken.id, replacement: 1 });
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

test("a message not handed over yet follows its conversation through each model switch, and goes in once", async () => {
  for (const sentTo of ["a running program", "a program being replaced"]) {
    await withRig(async (rig) => {
      const { inputs } = rig.again.next.seats.pipes;
      const inbox = pipeInboxOf(rig);
      const caller = listenerOf();
      const askA = takeLine(inputs, {
        seat: SEAT,
        token: rig.token,
        written: undefined,
        ...TARGET_A,
        replacement: 0,
      });
      if (sentTo === "a program being replaced") {
        reportReplacing(rig, 1, KEEPS);
        inbox.queue.receive(message("m1", WORDS), caller);
      } else {
        // The daemon cannot write yet, so the message waits for the program that runs.
        inbox.queue.receive(message("m1", WORDS), caller);
        reportReplacing(rig, 1, KEEPS);
      }
      await askA;
      await inbox.settle();
      reportReplaced(rig, FIRST_REPLACED_PID, 1);
      // The switch is rolled back, so the program is replaced again before the message went in. A late copy of the
      // first report changes nothing.
      reportReplacing(rig, 2, KEEPS);
      reportReplacing(rig, 1);
      reportReplaced(rig, SECOND_REPLACED_PID, 2);
      const line = await takesMessage(rig, TARGET_C, 2, inbox.tick);
      expect(JSON.parse(line), sentTo).toMatchObject({ message: { content: WORDS } });
      expect(caller.receiptsOf("m1"), sentTo).not.toContain("refused");

      const after = askLauncher(rig, TARGET_C, { replacement: 2 });
      await inbox.tick();
      rig.again.next.clock.advance(PIPE_HOLD_MS);
      expect(await after, sentTo).toEqual({ ok: true, value: undefined });
    });
  }
});

test("a clear between a message and the program that runs now refuses it, whatever switches came around it", async () => {
  const last = 3;
  for (const [first, second] of [
    [KEEPS, {}],
    [{}, KEEPS],
  ] as const) {
    await withRig(async (rig) => {
      const { inputs } = rig.again.next.seats.pipes;
      const inbox = pipeInboxOf(rig);
      const caller = listenerOf();
      const askA = takeLine(inputs, {
        seat: SEAT,
        token: rig.token,
        written: undefined,
        ...TARGET_A,
        replacement: 0,
      });
      reportReplacing(rig, 1, KEEPS);
      await askA;
      inbox.queue.receive(message("m1", WORDS), caller);
      await inbox.settle();
      reportReplaced(rig, FIRST_REPLACED_PID, 1);
      reportReplacing(rig, 2, first);
      reportReplacing(rig, last, second);
      reportReplaced(rig, SECOND_REPLACED_PID, last);
      const askC = askLauncher(rig, TARGET_C, { replacement: last });
      await inbox.tick();
      expect(caller.heard.at(-1)).toMatchObject({
        receipt: "refused",
        detail: expect.stringContaining("replaced"),
      });
      rig.again.next.clock.advance(PIPE_HOLD_MS);
      expect(await askC).toEqual({ ok: true, value: undefined });
    });
  }
});
