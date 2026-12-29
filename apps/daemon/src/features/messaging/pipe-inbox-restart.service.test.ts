import { expect, test } from "bun:test";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import { line as inboxLine, ROOT, settle, takingTurns, world } from "./_inbox-sockets-world.ts";
import { messageFor, RUN, SEAT } from "./_turn-inbox-contract-fixtures.ts";
import { createInboxTransportMemory } from "./inbox-transport.memory.ts";
import type { PipeFacts, StoredTurnMessage, TranscriptMark } from "./turn-inbox.types.ts";
import { answerOf, storedAnswerOf } from "./turn-inbox-answers.service.ts";

/*
 * A pipe seat outlives a daemon restart, and so does what its program did with a line the last daemon handed it. The
 * next daemon reads that from the transcript, from the mark kept before the line went, and never hands it again.
 */

type Outage = "entered" | "taken in" | "dropped" | "held, then entered" | "never shown";
type World = ReturnType<typeof world>;

const UUID = "5d0c3e7a-41b2-4f39-8e1d-2a7b9c6f0e43";
const MARK = { path: "memory-transcript", offset: 0 } as const;
const EARLY_UUID = "b1f6a2c4-0d3e-4c58-9a7b-6e2f1d8c3a05";

interface Handed {
  readonly target?: PipeTarget | undefined;
  readonly name?: string;
  readonly uuid?: string;
  readonly mark?: TranscriptMark;
  /** How the row was admitted, when not the fixture's default. */
  readonly admitted?: Parameters<typeof messageFor>[1];
}

/** A row the last daemon handed to the launcher: stored `entering`, at `write`, with its mark. */
function handedRow(write: PipeFacts["write"], handed: Handed = {}): StoredTurnMessage {
  const { target, name = "handed", uuid = UUID, mark = MARK, admitted } = handed;
  const row = messageFor(name, admitted);
  let phase: PipeFacts["phase"] = "inSession";
  if (write === "handed") {
    phase = "sending";
  }
  const seam: PipeFacts = { kind: "pipe", uuid, target, phase, isNow: false, mark, write };
  return {
    ...row,
    stage: "entering",
    answers: [...row.answers, storedAnswerOf({ id: row.id, receipt: "entering" })],
    seam,
  };
}

/** What the program did with the line while no daemon ran. */
async function during(next: World, outage: Outage, text: string): Promise<void> {
  const { pipeSession } = next;
  const line = { text, uuid: UUID, isNow: false };
  if (outage === "never shown") {
    return;
  }
  if (outage !== "entered") {
    pipeSession.startTurn();
  }
  await pipeSession.send(SEAT, line);
  if (outage === "taken in") {
    pipeSession.toolStep();
  } else if (outage === "dropped") {
    pipeSession.clearQueue();
  }
}

interface Restart {
  readonly sent?: PipeTarget;
  readonly now?: PipeTarget;
  /** The launcher has not yet asked for input since the restart. */
  readonly isLauncherUnheard?: boolean;
}

async function restarted(
  write: PipeFacts["write"],
  outage: Outage,
  restart: Restart = {},
): Promise<{ next: World; row: StoredTurnMessage }> {
  const row = handedRow(write, { target: restart.sent });
  const next = world([{ ...takingTurns(SEAT), run: RUN, isPipe: true }]);
  next.inbox.insert(row);
  await during(next, outage, row.text);
  next.pipeSession.setTarget(restart.now);
  next.pipeSession.setLauncherAsked(restart.isLauncherUnheard !== true);
  await next.sockets.reconcile();
  next.sockets.tick();
  await next.sockets.settled();
  return { next, row };
}

function receiptsOf(next: World, row: StoredTurnMessage): readonly string[] {
  return (next.inbox.find(SEAT, row.id)?.answers ?? []).map(answerOf).map(({ receipt }) => receipt);
}

const ENTERED = ["entered", "settled"];
const FIRST_CHILD: PipeTarget = { childId: "child-1" };
const SUCCESSOR: PipeTarget = { childId: "child-2" };

test("outage records decide the outcome without another handoff, even after a child switch", async () => {
  for (const [write, outage, restart, ending] of [
    ["written", "entered", {}, ENTERED],
    ["handed", "entered", {}, ENTERED],
    ["unconfirmed", "taken in", {}, ENTERED],
    ["written", "dropped", {}, ["cancelled"]],
    ["written", "entered", { sent: FIRST_CHILD, now: SUCCESSOR }, ENTERED],
  ] as const) {
    const { next, row } = await restarted(write, outage, restart);
    const label = JSON.stringify({ write, outage, restart });
    expect(receiptsOf(next, row), label).toEqual(["accepted", "entering", ...ending]);
    expect(next.inbox.openOf(SEAT), label).toEqual([]);
    expect(next.pipeSession.written(), label).toHaveLength(1);
    await next.sockets.stop();
  }
});

test("without transcript evidence, lost writes and replaced children end uncertain rather than retry", async () => {
  for (const [write, restart, detail] of [
    ["handed", {}, "seatd restarted"],
    ["unconfirmed", {}, "seatd restarted"],
    ["written", { sent: FIRST_CHILD, now: SUCCESSOR }, "replaced"],
    ["written", { sent: FIRST_CHILD }, "replaced"],
  ] as const) {
    const { next, row } = await restarted(write, "never shown", restart);
    const label = JSON.stringify({ write, restart });
    const last = next.inbox.find(SEAT, row.id)?.answers.map(answerOf).at(-1);
    expect(receiptsOf(next, row), label).toEqual(["accepted", "entering", "uncertain"]);
    expect(last, label).toMatchObject({ receipt: "uncertain", reason: "write-unconfirmed" });
    expect(JSON.stringify(last), label).toContain(detail);
    expect(next.inbox.openOf(SEAT), label).toEqual([]);
    expect(next.pipeSession.written(), label).toHaveLength(0);
    await next.sockets.stop();
  }
});

test("a restored line waits out a short lease loss, then is judged from the transcript", async () => {
  let isReady = true;
  const row = handedRow("handed");
  const next = world([{ ...takingTurns(SEAT), run: RUN, isPipe: true }], { isReady: (): boolean => isReady });
  next.inbox.insert(row);
  await next.sockets.reconcile();

  isReady = false;
  await next.pipeSession.send(SEAT, { text: row.text, uuid: UUID, isNow: false });
  next.sockets.tick();
  await next.sockets.settled();
  expect(receiptsOf(next, row)).toEqual(["accepted", "entering"]);

  isReady = true;
  next.sockets.tick();
  await next.sockets.settled();
  expect(receiptsOf(next, row)).toEqual(["accepted", "entering", "entered", "settled"]);
  expect(next.pipeSession.written()).toHaveLength(1);
  await next.sockets.stop();
});

test("a held line survives restart until its turn, including while the launcher has not asked again", async () => {
  for (const restart of [{}, { sent: FIRST_CHILD, isLauncherUnheard: true }] as const) {
    const { next, row } = await restarted("written", "held, then entered", restart);
    const label = JSON.stringify(restart);
    expect(
      next.inbox.openOf(SEAT).map(({ id }) => id),
      label,
    ).toEqual([row.id]);
    expect(receiptsOf(next, row), label).not.toContain("uncertain");
    if ("sent" in restart) {
      next.pipeSession.setLauncherAsked(true);
      next.pipeSession.setTarget(restart.sent);
    }
    next.pipeSession.endTurn();
    next.sockets.tick();
    await next.sockets.settled();
    expect(receiptsOf(next, row).slice(-2), label).toEqual(ENTERED);
    expect(receiptsOf(next, row), label).not.toContain("uncertain");
    expect(next.pipeSession.written(), label).toHaveLength(1);
    await next.sockets.stop();
  }
});

test("each restored line is read from its own mark, so one begun before another's mark is still entered", async () => {
  const next = world([{ ...takingTurns(SEAT), run: RUN, isPipe: true }]);
  const early = handedRow("written", { name: "early-mark", uuid: EARLY_UUID });
  await next.pipeSession.send(SEAT, { text: early.text, uuid: EARLY_UUID, isNow: false });
  next.pipeSession.endTurn();
  const mark = next.pipeSession.mark(SEAT);
  const late = handedRow("written", { name: "late-mark", mark, admitted: { admittedAt: 0 } });
  await next.pipeSession.send(SEAT, { text: late.text, uuid: UUID, isNow: false });
  next.inbox.insert(late);
  next.inbox.insert(early);
  await next.sockets.reconcile();
  next.sockets.tick();
  await next.sockets.settled();

  expect(receiptsOf(next, late)).toEqual(["accepted", "entering", ...ENTERED]);
  expect(receiptsOf(next, early)).toEqual(["accepted", "entering", ...ENTERED]);
  await next.sockets.stop();
});

test("restart while promoting reads a late intake before trying any control or a second copy", async () => {
  const row = handedRow("written");
  const next = world([{ ...takingTurns(SEAT), run: RUN, isPipe: true }]);
  next.inbox.insert({
    ...row,
    seam: {
      kind: "pipe",
      phase: "cancelling",
      isPromoting: true,
      isNow: false,
      uuid: UUID,
      mark: MARK,
      write: "written",
    },
  });
  await during(next, "taken in", row.text);
  await next.sockets.reconcile();
  next.sockets.tick();
  await next.sockets.settled();
  expect(receiptsOf(next, row).slice(-2)).toEqual(ENTERED);
  expect(next.pipeSession.written()).toHaveLength(1);
  expect(next.pipeSession.ran()).toEqual([row.text]);
  const transport = createInboxTransportMemory();
  const connection = next.listener.connect(`${ROOT}/inbox/${SEAT}.sock`, transport);
  connection?.received(inboxLine({ v: 1, now: row.id }));
  await settle();
  expect(transport.lines()).toEqual([{ now: row.id, receipt: "done" }]);
  await next.sockets.stop();
});
