import { expect, test } from "bun:test";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import { takingTurns, world } from "./_inbox-sockets-world.ts";
import { messageFor, RUN, SEAT } from "./_turn-inbox-contract-fixtures.ts";
import type { PipeFacts, StoredTurnMessage } from "./turn-inbox.types.ts";
import { answerOf, storedAnswerOf } from "./turn-inbox-answers.service.ts";

/*
 * A pipe seat outlives a daemon restart, and so does what its program did with a line the last daemon handed it. The
 * next daemon reads that from the transcript, from the mark kept before the line went, and never hands it again.
 */

type Outage = "entered" | "taken in" | "dropped" | "held, then entered" | "never shown";
type World = ReturnType<typeof world>;

const UUID = "5d0c3e7a-41b2-4f39-8e1d-2a7b9c6f0e43";
const MARK = { path: "memory-transcript", offset: 0 } as const;

/** A row the last daemon handed to the launcher: stored `entering`, at `write`, with its mark. */
function handedRow(write: PipeFacts["write"], target?: PipeTarget): StoredTurnMessage {
  const row = messageFor("handed");
  let phase: PipeFacts["phase"] = "inSession";
  if (write === "handed") {
    phase = "sending";
  }
  const seam: PipeFacts = { kind: "pipe", uuid: UUID, target, phase, isNow: false, mark: MARK, write };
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

async function restarted(
  write: PipeFacts["write"],
  outage: Outage,
  targets: { readonly sent?: PipeTarget; readonly now?: PipeTarget } = {},
): Promise<{ next: World; row: StoredTurnMessage }> {
  const row = handedRow(write, targets.sent);
  const next = world([{ ...takingTurns(SEAT), run: RUN, isPipe: true }]);
  next.inbox.insert(row);
  await during(next, outage, row.text);
  next.pipeSession.setTarget(targets.now);
  await next.sockets.reconcile();
  next.sockets.tick();
  await next.sockets.settled();
  return { next, row };
}

function receiptsOf(next: World, row: StoredTurnMessage): readonly string[] {
  return (next.inbox.find(SEAT, row.id)?.answers ?? []).map(answerOf).map(({ receipt }) => receipt);
}

interface Judged {
  readonly write: PipeFacts["write"];
  readonly outage: Outage;
  /** The receipts after `entering`. */
  readonly after: readonly string[];
  /** The lines written to the program in all. */
  readonly lines: number;
}

const ENTERED = ["entered", "settled"];

const JUDGED: readonly (readonly [string, Judged])[] = [
  [
    "a written line begun while seatd was down is entered, never handed again",
    { write: "written", outage: "entered", after: ENTERED, lines: 1 },
  ],
  [
    "a line still marked handed and begun is entered, never handed again",
    { write: "handed", outage: "entered", after: ENTERED, lines: 1 },
  ],
  [
    "an unconfirmed line the running turn took in is entered",
    { write: "unconfirmed", outage: "taken in", after: ENTERED, lines: 1 },
  ],
  [
    "a written line the session dropped unrun is cancelled",
    { write: "written", outage: "dropped", after: ["cancelled"], lines: 1 },
  ],
  [
    "a handed line the transcript never showed is uncertain, never handed again",
    { write: "handed", outage: "never shown", after: ["uncertain"], lines: 0 },
  ],
  [
    "an unconfirmed line the transcript never showed is uncertain",
    { write: "unconfirmed", outage: "never shown", after: ["uncertain"], lines: 0 },
  ],
];

test.each(JUDGED)("%s", async (_title, judged) => {
  const { next, row } = await restarted(judged.write, judged.outage);

  expect(receiptsOf(next, row)).toEqual(["accepted", "entering", ...judged.after]);
  expect(next.inbox.openOf(SEAT)).toEqual([]);
  expect(next.pipeSession.written()).toHaveLength(judged.lines);
  await next.sockets.stop();
});

test("a written line the program holds stays open after a restart, and is entered when its turn comes", async () => {
  const { next, row } = await restarted("written", "held, then entered");
  expect(next.inbox.openOf(SEAT).map(({ id }) => id)).toEqual([row.id]);
  expect(receiptsOf(next, row)).not.toContain("uncertain");

  next.pipeSession.endTurn();
  next.sockets.tick();
  await next.sockets.settled();

  expect(receiptsOf(next, row).slice(-2)).toEqual(["entered", "settled"]);
  expect(next.pipeSession.written()).toHaveLength(1);
  await next.sockets.stop();
});

test("a never-shown line is answered uncertain because seatd restarted, not refused as unsent", async () => {
  const { next, row } = await restarted("handed", "never shown");
  const last = next.inbox.find(SEAT, row.id)?.answers.map(answerOf).at(-1);

  expect(last).toMatchObject({ receipt: "uncertain", reason: "write-unconfirmed" });
  expect(JSON.stringify(last)).toContain("seatd restarted");
  await next.sockets.stop();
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

const FIRST_CHILD: PipeTarget = { childId: "child-1" };
const SUCCESSOR: PipeTarget = { childId: "child-2" };

test("a held line stays open until its launcher asks for input again after a restart, then is entered", async () => {
  const { next, row } = await restarted("written", "held, then entered", { sent: FIRST_CHILD });
  expect(next.inbox.openOf(SEAT).map(({ id }) => id)).toEqual([row.id]);

  next.pipeSession.setTarget(FIRST_CHILD);
  next.pipeSession.endTurn();
  next.sockets.tick();
  await next.sockets.settled();

  expect(receiptsOf(next, row).slice(-2)).toEqual(["entered", "settled"]);
  expect(receiptsOf(next, row)).not.toContain("uncertain");
  await next.sockets.stop();
});

test("a restored line the replacing program never showed is uncertain, its bridge replaced", async () => {
  const { next, row } = await restarted("written", "never shown", { sent: FIRST_CHILD, now: SUCCESSOR });
  const last = next.inbox.find(SEAT, row.id)?.answers.map(answerOf).at(-1);

  expect(last).toMatchObject({ receipt: "uncertain", reason: "write-unconfirmed" });
  expect(JSON.stringify(last)).toContain("replaced");
  expect(next.pipeSession.written()).toHaveLength(0);
  await next.sockets.stop();
});

test("a restored line begun before its program was replaced is still entered", async () => {
  const { next, row } = await restarted("written", "entered", { sent: FIRST_CHILD, now: SUCCESSOR });

  expect(receiptsOf(next, row)).toEqual(["accepted", "entering", "entered", "settled"]);
  await next.sockets.stop();
});
