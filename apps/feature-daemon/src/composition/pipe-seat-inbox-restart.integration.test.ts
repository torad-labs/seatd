import { expect, test } from "bun:test";
import type { InboxAnswer } from "@seatd/protocol/inbox";
import { messageFor } from "#features/messaging/_turn-inbox-contract-fixtures.ts";
import { listenerOf, message } from "#features/messaging/_turn-queue-world.ts";
import type { PipeMark, PipeRead } from "#features/messaging/pipe-session.port.ts";
import { createTurnInboxRepositoryMemory } from "#features/messaging/turn-inbox.repository.memory.ts";
import type { StoredTurnMessage } from "#features/messaging/turn-inbox.types.ts";
import { answerOf, storedAnswerOf } from "#features/messaging/turn-inbox-answers.service.ts";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import {
  CLAUDE,
  launcherAsks,
  launcherWrote,
  MESSAGE_UUID,
  pipeInboxOf,
  type Rig,
  sessionWrites,
  withRig,
} from "./_pipe-inbox-rig.ts";
import { SEAT } from "./_pipe-seat-world.ts";
import { createPipeSessionBridge } from "./pipe-session-bridge.ts";

/*
 * A line the last daemon wrote to a pipe seat's launcher, restored by the next daemon and judged from the program's
 * transcript on disk, as the daemon wires its pipe inbox: the seat service, its pipe inputs and the transcript reader
 * are the daemon's own, the clock is the world's. What the program did with the line is never lost to a replacement
 * before the first look, a launcher that stops asking, or a record half written when the daemon looked.
 */

const FIRST_CHILD: PipeTarget = { childId: "child-a" };
const REPLACEMENT: PipeTarget = { childId: "child-b" };
/** Longer than the first poll's window and the launcher's silence allowance together. */
const PAST_EVERY_WAIT_MS = 30_000;
/** How long the launcher's poll before the restart is left waiting. */
const POLL_HOLD_MS = 5000;
const REPLACEMENT_PID = 7200;
const FRESH_UUID = "9a3e5c71-2b8d-4f06-b1c4-7d2e8f5a0c96";
const OLDER_UUID = "3c8f1e24-6a5b-4d97-8e02-b7f4a1c9d360";
const ENTERED = ["accepted", "entering", "entered", "settled"];

/** Writes `text` at the transcript's end, with no line break of its own, as a program part way through a record. */
async function appendTo(path: string, text: string): Promise<void> {
  await Bun.write(path, `${await Bun.file(path).text()}${text}`);
}

interface Restored {
  readonly probe: ReturnType<typeof pipeInboxOf>;
  readonly row: StoredTurnMessage;
  receipts(): readonly string[];
  /** What the transcript the line went to shows of it, from its mark. */
  original(): PipeRead;
}

/** The row of a line the last daemon wrote to the launcher's first child, with the transcript's end as its mark. */
/** A row the last daemon wrote to the launcher's first child, its mark at `mark`. */
function handedRow(messageId: string, uuid: string, mark: PipeMark): StoredTurnMessage {
  const row = messageFor(messageId, { seat: SEAT });
  return {
    ...row,
    stage: "entering",
    answers: [...row.answers, storedAnswerOf({ id: row.id, receipt: "entering" })],
    seam: {
      kind: "pipe",
      phase: "inSession",
      write: "written",
      target: FIRST_CHILD,
      uuid,
      isNow: false,
      mark,
    },
  };
}

interface Restoring {
  /** The uuid the queue gives a fresh line. */
  newId?(): string;
  /** The uuid of a row restored before this one, under the message id `older`. */
  readonly olderUuid?: string;
}

function restored(rig: Rig, restoring: Restoring = {}): Restored {
  const session = createPipeSessionBridge({
    seats: rig.again.next.seats,
    harnessOf: () => CLAUDE,
    transcripts: rig.transcripts,
    newId: () => MESSAGE_UUID,
  });
  const mark = session.mark(SEAT);
  const row = handedRow(MESSAGE_UUID, MESSAGE_UUID, mark);
  const waiting: StoredTurnMessage[] = [];
  if (restoring.olderUuid !== undefined) {
    waiting.push(handedRow("older", restoring.olderUuid, mark));
  }
  waiting.push(row);
  const inbox = createTurnInboxRepositoryMemory();
  for (const restoredRow of waiting) {
    inbox.insert(restoredRow);
  }
  return {
    probe: pipeInboxOf(rig, restoring.newId, { inbox, waiting }),
    row,
    receipts: (): readonly string[] =>
      (inbox.find(SEAT, row.id)?.answers ?? []).map(answerOf).map(({ receipt }) => receipt),
    original: (): PipeRead =>
      session.read(SEAT, {
        from: mark,
        uuids: [MESSAGE_UUID],
        texts: [row.text],
        uuidOnly: [MESSAGE_UUID],
        isPinnedToPath: true,
      }),
  };
}

test("a line its program began is entered though the program was replaced before the daemon first looked", async () => {
  await withRig(async (rig) => {
    const { probe, row, receipts, original } = restored(rig);
    sessionWrites(rig, { type: "user", uuid: MESSAGE_UUID, message: { role: "user", content: row.text } });
    rig.replaceWithoutTranscript();
    const poll = launcherAsks(rig, REPLACEMENT);
    rig.again.next.clock.advance(PAST_EVERY_WAIT_MS);

    await probe.tick();
    await poll;

    expect(original().started.has(MESSAGE_UUID)).toBe(true);
    expect(receipts()).toEqual(ENTERED);
  });
});

test("a line whose launcher never asks again after replacing its program is answered uncertain, not left open", async () => {
  await withRig(
    async (rig) => {
      const { probe, receipts } = restored(rig);
      expect(rig.again.next.seats.pipes.inputs.targetSnapshot(SEAT)).toMatchObject({
        generation: 1,
        isPending: true,
      });
      rig.again.next.clock.advance(PAST_EVERY_WAIT_MS);

      await probe.tick();

      expect(rig.again.next.seats.pipes.inputs.launcherRefusal(SEAT)?.failureKind).toBe(
        "launcher-not-asking",
      );
      expect(receipts().at(-1)).toBe("uncertain");
    },
    async (world, seat) => {
      const replacing = { token: seat.plan.token, replacement: 1 };
      const { pipes } = world.seats;
      expect(pipes.report(SEAT, { ...replacing, event: { kind: "replacing" } }).ok).toBe(true);
      world.pids.run(REPLACEMENT_PID);
      expect(pipes.report(SEAT, { ...replacing, event: { kind: "replaced", pid: REPLACEMENT_PID } }).ok).toBe(
        true,
      );
      const poll = pipes.inputs.take(SEAT, { ...replacing, written: undefined, ...FIRST_CHILD });
      world.clock.advance(POLL_HOLD_MS);
      await poll;
    },
  );
});

test("a line whose record was half written when the daemon first looked is entered once the record is whole", async () => {
  await withRig(async (rig) => {
    const { probe, row, receipts } = restored(rig);
    const record = JSON.stringify({
      type: "user",
      uuid: MESSAGE_UUID,
      message: { role: "user", content: row.text },
    });
    const poll = launcherAsks(rig, FIRST_CHILD);
    const split = 30;
    await appendTo(rig.livePath, record.slice(0, split));
    await probe.tick();
    expect(receipts().at(-1)).toBe("entering");

    await appendTo(rig.livePath, `${record.slice(split)}\n`);
    await probe.tick();
    await probe.tick();

    expect(receipts()).toEqual(ENTERED);
    rig.again.next.clock.advance(PAST_EVERY_WAIT_MS);
    await poll;
  });
});

test("a fresh line in the same words as a restored one is not settled by the restored line's record", async () => {
  await withRig(async (rig) => {
    const { probe, row, receipts } = restored(rig, { newId: () => FRESH_UUID });
    const asking = launcherAsks(rig, FIRST_CHILD);
    await probe.tick();
    const caller = listenerOf();
    probe.queue.receive(message("fresh", row.text), caller);
    const sending = probe.tick();
    const { next } = await launcherWrote(rig, asking, FIRST_CHILD);
    await sending;
    expect(caller.receiptsOf("fresh")).toEqual(["accepted", "entering"]);

    sessionWrites(rig, { type: "user", uuid: MESSAGE_UUID, message: { role: "user", content: row.text } });
    await probe.tick();

    expect(receipts()).toEqual(ENTERED);
    expect(caller.receiptsOf("fresh")).toEqual(["accepted", "entering"]);
    rig.again.next.seats.pipes.inputs.onSeatEnded(SEAT, rig.token);
    await next;
  });
});

test("a restored line's record written between the daemon's reads never settles a fresh line in the same words", async () => {
  await withRig(async (rig) => {
    const { probe, row, receipts } = restored(rig, { newId: () => FRESH_UUID, olderUuid: OLDER_UUID });
    const asking = launcherAsks(rig, FIRST_CHILD);
    await probe.tick();
    const caller = listenerOf();
    probe.queue.receive(message("fresh", row.text), caller);
    const sending = probe.tick();
    const { next } = await launcherWrote(rig, asking, FIRST_CHILD);
    await sending;
    // The restored line's record lands as the older one is judged, after this look's reads.
    probe.queue.receive(
      { kind: "status", id: messageFor("older").id },
      {
        write: (answer: InboxAnswer): void => {
          if ("receipt" in answer && answer.receipt === "entered") {
            sessionWrites(rig, {
              type: "user",
              uuid: MESSAGE_UUID,
              message: { role: "user", content: row.text },
            });
          }
        },
      },
    );
    sessionWrites(rig, { type: "user", uuid: OLDER_UUID, message: { role: "user", content: row.text } });

    await probe.tick();
    await probe.tick();

    expect(receipts()).toEqual(ENTERED);
    expect(caller.receiptsOf("fresh")).toEqual(["accepted", "entering"]);
    rig.again.next.seats.pipes.inputs.onSeatEnded(SEAT, rig.token);
    await next;
  });
});
