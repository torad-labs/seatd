import { expect, test } from "bun:test";
import { listenerOf, message } from "#features/messaging/_turn-queue-world.ts";
import { createTurnInboxRepositoryMemory } from "#features/messaging/turn-inbox.repository.memory.ts";
import { PIPE_HOLD_MS } from "#features/seats/seat-pipe-input.service.ts";
import { PIPE_REPLACE_WINDOW_MS } from "#features/seats/seat-pipe-line.service.ts";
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

const CLEAR_FIRST = "a clear typed in the session runs first";

/** Each message its own uuid, which every daemon over the same store goes on from. */
function countedIds(): () => string {
  let count = 0;
  return () => {
    count += 1;
    return `5eed0000-0000-4000-8000-00000000000${count}`;
  };
}

/** What the launcher is handed for its ask, once `offering` is over: nothing when that ends with the ask still open. */
async function handedFor(
  rig: Rig,
  asking: ReturnType<typeof askLauncher>,
  offering: Promise<void>,
): Promise<{ readonly id: string; readonly line: string } | undefined> {
  const taken = await Promise.race([asking, offering]);
  if (taken?.ok === true && taken.value !== undefined) {
    return taken.value;
  }
  rig.again.next.clock.advance(PIPE_HOLD_MS);
  await asking;
  return undefined;
}

/** The launcher gives back every line it is offered while the clear waits, `id` the first. */
async function handsBack(rig: Rig, id: string, offering: Promise<void>): Promise<void> {
  const asking = askLauncher(rig, TARGET_A, { unwritten: id, unwrittenReason: CLEAR_FIRST, replacement: 0 });
  const again = await handedFor(rig, asking, offering);
  if (again !== undefined) {
    await handsBack(rig, again.id, offering);
  }
}

/** Every line the program started for the clear is given, in order; `written` is the one before. */
async function linesAfterClear(rig: Rig, tick: () => Promise<void>, written = ""): Promise<string[]> {
  const asking = askLauncher(rig, TARGET_B, { written, replacement: 1 });
  const offering = tick();
  const taken = await handedFor(rig, asking, offering);
  if (taken === undefined) {
    return [];
  }
  return [taken.line, ...(await linesAfterClear(rig, tick, taken.id))];
}

function contentsOf(lines: readonly string[]): readonly unknown[] {
  return lines.map((line) => JSON.parse(line).message.content);
}

test("every message waiting behind one handed back goes in after the clear, in order, through a daemon restart too", async () => {
  for (const isRestarted of [false, true]) {
    await withRig(async (rig) => {
      const store = createTurnInboxRepositoryMemory();
      const newId = countedIds();
      let inbox = pipeInboxOf(rig, newId, { inbox: store });
      let caller = listenerOf();
      const sends = (id: string): void => inbox.queue.receive(message(id, `words of ${id}`), caller);
      const handed = await handedTo(rig, TARGET_A, 0, () => {
        sends("m1");
        sends("m2");
        return inbox.settle();
      });
      await handsBack(rig, handed.id, handed.sending);
      sends("m3");
      if (isRestarted) {
        inbox.queue.detach();
        inbox = pipeInboxOf(rig, newId, { inbox: store, waiting: store.openOf(SEAT) });
        caller = listenerOf();
      }
      sends("m4");
      reportReplacing(rig, 1);
      reportReplaced(rig, FIRST_REPLACED_PID, 1);
      expect(contentsOf(await linesAfterClear(rig, inbox.tick)), `restarted: ${isRestarted}`).toEqual(
        ["m1", "m2", "m3", "m4"].map((id) => `words of ${id}`),
      );
    });
  }
});

test("a message sent while one handed back is at the launcher again goes in after the clear with it", async () => {
  await withRig(async (rig) => {
    const inbox = pipeInboxOf(rig, countedIds());
    const caller = listenerOf();
    const first = await handedTo(rig, TARGET_A, 0, () => {
      inbox.queue.receive(message("m1", "words of m1"), caller);
      return inbox.settle();
    });
    await handsBack(rig, first.id, first.sending);
    const again = await handedTo(rig, TARGET_A, 0, inbox.tick);
    inbox.queue.receive(message("m2", "words of m2"), caller);
    reportReplacing(rig, 1);
    rig.again.next.clock.advance(PIPE_HOLD_MS);
    reportReplaced(rig, FIRST_REPLACED_PID, 1);
    const asking = askLauncher(rig, TARGET_B, { unwritten: again.id, replacement: 1 });
    expect(await handedFor(rig, asking, again.sending)).toBeUndefined();
    expect(contentsOf(await linesAfterClear(rig, inbox.tick))).toEqual(["words of m1", "words of m2"]);
  });
});

test("a message sent before a clear that is rolled back goes to the program started again, though that one asks first", async () => {
  await withRig(async (rig) => {
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    const askA = askLauncher(rig, TARGET_A, { replacement: 0 });
    rig.again.next.clock.advance(PIPE_HOLD_MS);
    await askA;
    inbox.queue.receive(message("m1", WORDS), caller);
    reportReplacing(rig, 1);
    const early = askLauncher(rig, TARGET_B, { replacement: 1 });
    await inbox.tick();
    expect(caller.receiptsOf("m1")).not.toContain("refused");
    rig.again.next.clock.advance(PIPE_HOLD_MS);
    await early;
    reportReplaced(rig, FIRST_REPLACED_PID, 1, 0);
    expect(await takesMessage(rig, TARGET_B, 1, inbox.tick)).toContain(WORDS);
  });
});

test("a message sent while one handed back is at the launcher again goes in after the clear, though the daemon restarts then", async () => {
  await withRig(async (rig) => {
    const store = createTurnInboxRepositoryMemory();
    const newId = countedIds();
    const inbox = pipeInboxOf(rig, newId, { inbox: store });
    const caller = listenerOf();
    const first = await handedTo(rig, TARGET_A, 0, () => {
      inbox.queue.receive(message("m1", "words of m1"), caller);
      return inbox.settle();
    });
    await handsBack(rig, first.id, first.sending);
    const again = await handedTo(rig, TARGET_A, 0, inbox.tick);
    inbox.queue.receive(message("m2", "words of m2"), caller);
    inbox.queue.detach();
    const next = pipeInboxOf(rig, newId, { inbox: store, waiting: store.openOf(SEAT) });
    reportReplacing(rig, 1);
    rig.again.next.clock.advance(PIPE_HOLD_MS);
    reportReplaced(rig, FIRST_REPLACED_PID, 1);
    // The line the last daemon had handed over leaves the launcher's slot.
    const asking = askLauncher(rig, TARGET_B, { unwritten: again.id, replacement: 1 });
    expect(await handedFor(rig, asking, again.sending)).toBeUndefined();
    expect(contentsOf(await linesAfterClear(rig, next.tick))).toEqual(["words of m2"]);
  });
});

test("a message sent before a clear is kept for as long as the launcher may take to go back to its program", async () => {
  await withRig(async (rig) => {
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    const askA = askLauncher(rig, TARGET_A, { replacement: 0 });
    rig.again.next.clock.advance(PIPE_HOLD_MS);
    await askA;
    inbox.queue.receive(message("m1", WORDS), caller);
    reportReplacing(rig, 1);
    rig.again.next.clock.advance(PIPE_REPLACE_WINDOW_MS - PIPE_HOLD_MS);
    const early = askLauncher(rig, TARGET_B, { replacement: 1 });
    await inbox.tick();
    expect(caller.receiptsOf("m1")).not.toContain("refused");
    rig.again.next.clock.advance(PIPE_HOLD_MS / 2);
    reportReplaced(rig, FIRST_REPLACED_PID, 1, 0);
    rig.again.next.clock.advance(PIPE_HOLD_MS);
    await early;
    expect(await takesMessage(rig, TARGET_B, 1, inbox.tick)).toContain(WORDS);
  });
});
