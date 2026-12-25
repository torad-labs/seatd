import { expect, test } from "bun:test";
import { listenerOf, message } from "#features/messaging/_turn-queue-world.ts";
import { PIPE_HOLD_MS } from "#features/seats/seat-pipe-input.service.ts";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import { pipeInboxOf, type Rig, WORDS, withRig } from "./_pipe-inbox-rig.ts";
import {
  askLauncher,
  FIRST_REPLACED_PID,
  KEEPS,
  reportReplaced,
  reportReplacing,
  TARGET_A,
  TARGET_B,
  takesMessage,
} from "./_pipe-replacing-launcher.ts";
import { SEAT } from "./_pipe-seat-world.ts";

/*
 * A pipe inbox message the launcher already had when its program was replaced. Nothing of it was written, so it goes to
 * the program that takes over when that one goes on with the conversation, and one handed back goes in after what it
 * waited for, a clear among them.
 */

/** The launcher's ask under `target` is handed the message, which stays in the launcher: its id. */
async function handedTo(
  rig: Rig,
  target: PipeTarget,
  replacement: number,
  tick: () => Promise<void>,
): Promise<{ readonly id: string; readonly sending: Promise<void> }> {
  const asking = askLauncher(rig, target, { replacement });
  const sending = tick();
  const taken = await asking;
  if (!taken.ok || taken.value === undefined) {
    throw new Error("the launcher was handed no line");
  }
  return { id: taken.value.id, sending };
}

/** Message m1 is in the launcher, for child A, when the program is replaced; child B's ask says it was not written. */
async function replacedUnder(
  rig: Rig,
  keeps: { readonly keepsConversation?: true },
): Promise<{
  readonly inbox: ReturnType<typeof pipeInboxOf>;
  readonly caller: ReturnType<typeof listenerOf>;
}> {
  const inbox = pipeInboxOf(rig);
  const caller = listenerOf();
  const { id, sending } = await handedTo(rig, TARGET_A, 0, () => {
    inbox.queue.receive(message("m1", WORDS), caller);
    return inbox.settle();
  });
  reportReplacing(rig, 1, keeps);
  // The switch takes longer than a line is given to be written.
  rig.again.next.clock.advance(PIPE_HOLD_MS);
  reportReplaced(rig, FIRST_REPLACED_PID, 1);
  await askLauncher(rig, TARGET_B, { unwritten: id, replacement: 1 });
  await sending;
  return { inbox, caller };
}

test("a message in the launcher when a model switch starts goes to the program that takes over", async () => {
  await withRig(async (rig) => {
    const { inbox, caller } = await replacedUnder(rig, KEEPS);
    const line = await takesMessage(rig, TARGET_B, 1, inbox.tick);
    expect(JSON.parse(line)).toMatchObject({ message: { content: WORDS } });
    expect(caller.receiptsOf("m1")).not.toContain("refused");
  });
});

test("a message in the launcher when a clear starts goes to no program", async () => {
  await withRig(async (rig) => {
    const { inbox, caller } = await replacedUnder(rig, {});
    const after = askLauncher(rig, TARGET_B, { replacement: 1 });
    await inbox.tick();
    expect(caller.heard.at(-1)).toMatchObject({ receipt: "refused", reason: "entry-failed" });
    rig.again.next.clock.advance(PIPE_HOLD_MS);
    expect(await after).toEqual({ ok: true, value: undefined });
  });
});

test("a message handed back behind a clear goes in after it, though another line kept it waiting in between", async () => {
  await withRig(async (rig) => {
    const { inputs } = rig.again.next.seats.pipes;
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    const { id, sending } = await handedTo(rig, TARGET_A, 0, () => {
      inbox.queue.receive(message("m1", WORDS), caller);
      return inbox.settle();
    });
    await askLauncher(rig, TARGET_A, {
      unwritten: id,
      unwrittenReason: "a clear typed in the session runs first",
      replacement: 0,
    });
    await sending;
    const other = inputs.offer(SEAT, "{}", { session: inputs.sessionOf(SEAT) });
    await inbox.tick();
    const taken = await askLauncher(rig, TARGET_A, { replacement: 0 });
    if (!taken.ok || taken.value === undefined) {
      throw new Error("the launcher was handed no line");
    }
    const askA = askLauncher(rig, TARGET_A, { written: taken.value.id, replacement: 0 });
    expect(await other).toEqual({ kind: "written" });
    reportReplacing(rig, 1);
    await askA;
    reportReplaced(rig, FIRST_REPLACED_PID, 1);
    const line = await takesMessage(rig, TARGET_B, 1, inbox.tick);
    expect(JSON.parse(line)).toMatchObject({ message: { content: WORDS } });
    expect(caller.receiptsOf("m1")).not.toContain("refused");
  });
});
