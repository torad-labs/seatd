import { describe, expect, test } from "bun:test";
import {
  type CreateTurnInboxRepository,
  endedWith,
  FINAL_AT,
  idsOf,
  LATER,
  messageFor,
  OTHER_SEAT,
  PIPE_WAITING,
  RUN,
  SEAT,
  TERMINAL_WAITING,
} from "./_turn-inbox-contract-fixtures.ts";
import { type StoredTurnMessage, TURN_INBOX_KEPT_MS } from "./turn-inbox.types.ts";
import { storedAnswerOf } from "./turn-inbox-answers.service.ts";
import { defineOverTests } from "./turn-inbox-over.repository.contract.ts";

function defineInsertTests(create: CreateTurnInboxRepository): void {
  test("lists unfinished rows across seats in admission order", () => {
    const repository = create();
    const first = messageFor("d-one", { seat: OTHER_SEAT, admittedAt: LATER });
    const finished = messageFor("d-two");
    const third = messageFor("d-three");
    repository.insert(first);
    repository.insert(finished);
    repository.insert(third);
    repository.update(endedWith(finished, { answer: { id: finished.id, receipt: "settled" } }));

    expect(idsOf(repository.listOpen())).toEqual(["d-one", "d-three"]);
    expect(idsOf(repository.openOf(SEAT))).toEqual(["d-three"]);
  });

  test("an inserted message is found by its seat and id, by its message id, and among the seat's open messages", () => {
    const repository = create();
    const message = messageFor("m-1");
    repository.insert(message);
    expect(repository.find(SEAT, message.id)).toEqual(message);
    expect(repository.findByMessageId("m-1")).toEqual(message);
    expect(repository.openOf(SEAT)).toEqual([message]);
  });

  test("a second message under an id the seat already holds is refused, and the first stays", () => {
    const repository = create();
    const first = messageFor("m-1", { id: "same" });
    repository.insert(first);
    expect(() => repository.insert({ ...messageFor("m-2", { id: "same" }), text: "other words" })).toThrow();
    expect(repository.find(SEAT, "same")).toEqual(first);
    expect(repository.findByMessageId("m-2")).toBeUndefined();
  });

  test("the same id on another seat is another message", () => {
    const repository = create();
    repository.insert(messageFor("m-1", { id: "same" }));
    repository.insert(messageFor("m-2", { id: "same", seat: OTHER_SEAT }));
    expect(repository.find(SEAT, "same")?.messageId).toBe("m-1");
    expect(repository.find(OTHER_SEAT, "same")?.messageId).toBe("m-2");
  });

  test("a message id already stored is refused, on any seat", () => {
    const repository = create();
    repository.insert(messageFor("m-1"));
    expect(() => repository.insert(messageFor("m-1", { seat: OTHER_SEAT, id: "another" }))).toThrow();
    expect(repository.find(OTHER_SEAT, "another")).toBeUndefined();
  });

  test("a message nobody stored is found nowhere", () => {
    const repository = create();
    expect(repository.find(SEAT, "nope")).toBeUndefined();
    expect(repository.findByMessageId("nope")).toBeUndefined();
    expect(repository.openOf(SEAT)).toEqual([]);
  });
}

function defineUpdateTests(create: CreateTurnInboxRepository): void {
  test("an update rewrites the stage, the answers, the seam and the time, each as it was handed", () => {
    const repository = create();
    const message = messageFor("m-1");
    repository.insert(message);
    const typing: StoredTurnMessage = {
      ...message,
      stage: "entering",
      answers: [
        ...message.answers,
        storedAnswerOf({
          id: message.id,
          receipt: "held",
          reason: "draft-in-box",
          since: "2026-11-24T18:02:12.030Z",
        }),
        storedAnswerOf({ id: message.id, receipt: "entering" }),
      ],
      seam: { ...TERMINAL_WAITING, nowOrder: 2, isInterrupted: true, attempts: 1, typingAt: 1500 },
      updatedAt: 1500,
    };
    repository.update(typing);
    expect(repository.find(SEAT, message.id)).toEqual(typing);

    const entered: StoredTurnMessage = {
      ...typing,
      stage: "entered",
      answers: [...typing.answers, storedAnswerOf({ id: message.id, receipt: "entered", seatWasIdle: true })],
      seam: {
        ...TERMINAL_WAITING,
        nowOrder: 2,
        isInterrupted: true,
        attempts: 1,
        enterAt: 1600,
        watchFrom: 1700,
      },
      updatedAt: 1700,
    };
    repository.update(entered);
    expect(repository.findByMessageId("m-1")).toEqual(entered);
  });
}

function definePipeFactsTests(create: CreateTurnInboxRepository): void {
  test("a pipe message's facts come back as they were stored, its mark and its cancel among them", () => {
    const repository = create();
    const message: StoredTurnMessage = { ...messageFor("m-1"), seam: PIPE_WAITING };
    repository.insert(message);
    expect(repository.find(SEAT, message.id)?.seam).toEqual(PIPE_WAITING);
    const cancelling: StoredTurnMessage = {
      ...message,
      seam: {
        ...PIPE_WAITING,
        phase: "cancelling",
        isNow: true,
        mark: { path: "/home/u/.claude/projects/p/s.jsonl", offset: 4096 },
        write: "written",
        cancel: { intent: "now", isWritten: true, judgeAt: 2500 },
      },
      updatedAt: LATER,
    };
    repository.update(cancelling);
    expect(repository.find(SEAT, message.id)).toEqual(cancelling);
    const unlocated: StoredTurnMessage = {
      ...cancelling,
      seam: { ...PIPE_WAITING, mark: { path: undefined, offset: 0 }, write: "handed" },
    };
    repository.update(unlocated);
    expect(repository.find(SEAT, message.id)?.seam).toEqual(unlocated.seam);
  });
}

function defineFixedFieldTests(create: CreateTurnInboxRepository): void {
  test("an update leaves what the insert fixed: the seat, the id, the origin, the sender, the hash, the run and the admission", () => {
    const repository = create();
    const message = messageFor("m-1");
    repository.insert(message);
    repository.update({
      ...message,
      origin: "verb",
      sender: "host",
      textHash: "another-hash",
      run: RUN + 1,
      admittedAt: LATER,
      stage: "entering",
      updatedAt: LATER,
    });
    expect(repository.find(SEAT, message.id)).toEqual({ ...message, stage: "entering", updatedAt: LATER });
  });

  test("updating a message nobody stored throws", () => {
    const repository = create();
    expect(() => repository.update(messageFor("ghost"))).toThrow();
    expect(repository.findByMessageId("ghost")).toBeUndefined();
  });
}

function defineOpenTests(create: CreateTurnInboxRepository): void {
  test("a seat's open messages are its own, not over, in the order they came in", () => {
    const repository = create();
    // The admission times and the ids run the other way from the order they came in, so neither orders them.
    repository.insert(messageFor("m-c", { admittedAt: 3000 }));
    repository.insert(messageFor("m-a", { admittedAt: 2000 }));
    repository.insert(messageFor("m-other", { seat: OTHER_SEAT }));
    repository.insert(messageFor("m-b", { admittedAt: 1000 }));
    repository.insert(messageFor("m-done", { admittedAt: 500 }));
    const done = repository.findByMessageId("m-done");
    const first = repository.findByMessageId("m-c");
    if (done === undefined || first === undefined) {
      throw new Error("the contract's messages were not stored");
    }
    repository.update(endedWith(done, { answer: { id: done.id, receipt: "settled" } }));
    // An update rewrites a message in place: the first one keeps its place in line.
    repository.update({ ...first, stage: "entering", updatedAt: 4000 });
    expect(idsOf(repository.openOf(SEAT))).toEqual(["m-c", "m-a", "m-b"]);
    expect(idsOf(repository.openOf(OTHER_SEAT))).toEqual(["m-other"]);
  });
}

function definePruneTests(create: CreateTurnInboxRepository): void {
  test("pruning deletes what was over seven days ago or longer, keeps what was over since, and never an open message", () => {
    const repository = create();
    const now = FINAL_AT + TURN_INBOX_KEPT_MS;
    const overSevenDays = messageFor("m-old");
    const overAlmostSevenDays = messageFor("m-recent");
    const openLongAgo = messageFor("m-open", { admittedAt: 1 });
    repository.insert(overSevenDays);
    repository.insert(overAlmostSevenDays);
    repository.insert(openLongAgo);
    repository.update(endedWith(overSevenDays, { answer: { id: overSevenDays.id, receipt: "settled" } }));
    repository.update(
      endedWith(overAlmostSevenDays, {
        answer: { id: overAlmostSevenDays.id, receipt: "settled" },
        at: FINAL_AT + 1,
      }),
    );

    expect(repository.prune(now - TURN_INBOX_KEPT_MS)).toBe(1);
    expect(repository.findByMessageId("m-old")).toBeUndefined();
    expect(repository.find(SEAT, overSevenDays.id)).toBeUndefined();
    expect(repository.findByMessageId("m-recent")?.finalAt).toBe(FINAL_AT + 1);
    expect(repository.openOf(SEAT)).toEqual([openLongAgo]);

    // However far the cutoff runs past them, an open message is never pruned.
    expect(repository.prune(now + TURN_INBOX_KEPT_MS)).toBe(1);
    expect(repository.openOf(SEAT)).toEqual([openLongAgo]);
    expect(repository.prune(now + TURN_INBOX_KEPT_MS)).toBe(0);
  });

  test("once a message is pruned its id is unknown, and a message sent under it is a new message", () => {
    const repository = create();
    const message = messageFor("m-1", { id: "reused" });
    repository.insert(message);
    repository.update(endedWith(message, { answer: { id: "reused", receipt: "settled" } }));
    repository.prune(FINAL_AT);
    const again = messageFor("m-2", { id: "reused", admittedAt: FINAL_AT + TURN_INBOX_KEPT_MS });
    repository.insert(again);
    expect(repository.find(SEAT, "reused")).toEqual(again);
    expect(repository.openOf(SEAT)).toEqual([again]);
  });
}

function defineAnswerTextTests(create: CreateTurnInboxRepository): void {
  test("an answer that is not one JSON object's text is refused at the write, and nothing of it is stored", () => {
    const repository = create();
    const message = messageFor("m-1");
    expect(() => repository.insert({ ...message, answers: ["not json"] })).toThrow();
    expect(repository.findByMessageId("m-1")).toBeUndefined();
    repository.insert(message);
    expect(() =>
      repository.update({ ...message, answers: [...message.answers, "[1]"], updatedAt: LATER }),
    ).toThrow();
    expect(repository.findByMessageId("m-1")).toEqual(message);
  });
}

/** The behavior every TurnInboxRepository adapter must show, SQLite included (35-durable-turn-inbox.md section 3). */
export function runTurnInboxRepositoryContract(name: string, create: CreateTurnInboxRepository): void {
  describe(`${name} keeps the turn inbox repository contract`, () => {
    defineInsertTests(create);
    defineUpdateTests(create);
    definePipeFactsTests(create);
    defineFixedFieldTests(create);
    defineAnswerTextTests(create);
    defineOverTests(create);
    defineOpenTests(create);
    definePruneTests(create);
  });
}
