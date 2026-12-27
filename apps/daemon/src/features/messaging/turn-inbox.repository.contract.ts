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
import { NO_TURN_ITEM, type StoredTurnMessage, TURN_INBOX_KEPT_MS } from "./turn-inbox.types.ts";
import { storedAnswerOf } from "./turn-inbox-answers.service.ts";
import { defineOverTests } from "./turn-inbox-over.repository.contract.ts";

function defineInsertTests(create: CreateTurnInboxRepository): void {
  test("the admission peer stays separate from the label when a retry comes from another process", () => {
    const store = create();
    const first = {
      ...messageFor("m-peer", { id: "same" }),
      sender: "claimed-name",
      senderPeer: { pid: 41, start: "82" },
    };
    store.insert(first);
    store.update({ ...first, sender: "changed", senderPeer: { pid: 42, start: "98" } });
    expect(store.find(SEAT, "same")).toEqual(first);
  });
  test("seat-local ids and global message ids remain independent after conflicts", () => {
    const repository = create();
    const first = messageFor("m-1", { id: "same" });
    const other = messageFor("m-2", { id: "same", seat: OTHER_SEAT });
    expect(repository.find(SEAT, "same")).toBeUndefined();
    expect(repository.findByMessageId("m-1")).toBeUndefined();
    expect(repository.openOf(SEAT)).toEqual([]);
    repository.insert(first);
    expect(() => repository.insert({ ...other, seat: SEAT, text: "other words" })).toThrow();
    expect(repository.findByMessageId("m-2")).toBeUndefined();
    expect(() => repository.insert({ ...other, messageId: "m-1" })).toThrow();
    expect(repository.find(OTHER_SEAT, "same")).toBeUndefined();
    repository.insert(other);
    expect(repository.find(SEAT, "same")).toEqual(first);
    expect(repository.find(OTHER_SEAT, "same")).toEqual(other);
    expect(repository.findByMessageId("m-1")).toEqual(first);
    expect(repository.openOf(SEAT)).toEqual([first]);
    expect(repository.openOf(OTHER_SEAT)).toEqual([other]);
  });
}

function typingOf(message: StoredTurnMessage): StoredTurnMessage {
  return {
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
}

function enteredOf(typing: StoredTurnMessage): StoredTurnMessage {
  return {
    ...typing,
    stage: "entered",
    answers: [...typing.answers, storedAnswerOf({ id: typing.id, receipt: "entered", seatWasIdle: true })],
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
}

function defineUpdateTests(create: CreateTurnInboxRepository): void {
  test("only an admitted message is updated, even once over, and no update rewrites its identity or admission", () => {
    const repository = create();
    const message = messageFor("m-1");
    const { id } = message;
    expect(() => repository.update(message)).toThrow();
    expect(repository.find(SEAT, id)).toBeUndefined();
    expect(repository.findByMessageId("m-1")).toBeUndefined();
    expect(repository.openOf(SEAT)).toEqual([]);
    repository.insert(message);
    const typing = typingOf(message);
    repository.update({
      ...typing,
      seat: OTHER_SEAT,
      id: "replacement",
      origin: "verb",
      sender: "host",
      textHash: "another-hash",
      run: RUN + 1,
      admittedAt: LATER,
    });
    expect(repository.find(OTHER_SEAT, "replacement")).toBeUndefined();
    expect(repository.find(SEAT, id)).toEqual(typing);

    const entered = enteredOf(typing);
    repository.update(entered);
    expect(repository.findByMessageId("m-1")).toEqual(entered);
    expect(repository.openOf(SEAT)).toEqual([entered]);

    // The last answer of a message that is over can still be replaced.
    repository.update(endedWith(entered, { answer: { id, receipt: "settled" } }));
    const corrected = endedWith(entered, {
      answer: { id, receipt: "uncertain", reason: "seat-gone" },
      at: FINAL_AT + 1,
    });
    repository.update(corrected);
    expect(repository.findByMessageId("m-1")).toEqual({ ...corrected, text: "", sent: NO_TURN_ITEM });
    expect(repository.openOf(SEAT)).toEqual([]);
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

function defineOpenTests(create: CreateTurnInboxRepository): void {
  test("a seat's open messages are its own, not over, in the order they came in", () => {
    const repository = create();
    // The admission times and the ids run the other way from the order they came in, so neither orders them.
    const first = messageFor("m-c", { admittedAt: 3000 });
    const done = messageFor("m-done", { admittedAt: 500 });
    repository.insert(first);
    repository.insert(messageFor("m-a", { admittedAt: 2000 }));
    repository.insert(messageFor("m-other", { seat: OTHER_SEAT }));
    repository.insert(messageFor("m-b", { admittedAt: 1000 }));
    repository.insert(done);
    repository.update(endedWith(done, { answer: { id: done.id, receipt: "settled" } }));
    // An update rewrites a message in place: the first one keeps its place in line.
    repository.update({ ...first, stage: "entering", updatedAt: 4000 });
    expect(idsOf(repository.listOpen())).toEqual(["m-c", "m-a", "m-other", "m-b"]);
    expect(idsOf(repository.openOf(SEAT))).toEqual(["m-c", "m-a", "m-b"]);
    expect(idsOf(repository.openOf(OTHER_SEAT))).toEqual(["m-other"]);
  });
}

function definePruneTests(create: CreateTurnInboxRepository): void {
  test("pruning frees ids at the seven-day boundary but never prunes open messages", () => {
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
    const again = messageFor("m-retry", { id: overSevenDays.id, admittedAt: now });
    repository.insert(again);
    expect(repository.find(SEAT, overSevenDays.id)).toEqual(again);
    expect(repository.findByMessageId("m-old")).toBeUndefined();
    expect(repository.openOf(SEAT)).toEqual([openLongAgo, again]);

    expect(repository.prune(now + TURN_INBOX_KEPT_MS)).toBe(1);
    expect(repository.openOf(SEAT)).toEqual([openLongAgo, again]);
    expect(repository.prune(now + TURN_INBOX_KEPT_MS)).toBe(0);
  });
}

function defineRefusalTests(create: CreateTurnInboxRepository): void {
  test("invalid answers and a final stage without a timestamp fail atomically on insert and update", () => {
    const repository = create();
    const message = messageFor("m-1");
    const invalid = [
      ["invalid JSON", { ...message, answers: ["not json"] }],
      ["array instead of answer", { ...message, answers: [...message.answers, "[1]"] }],
      ["missing finalAt", { ...message, stage: "final" }],
    ] as const;
    for (const [label, row] of invalid) {
      expect(() => repository.insert(row), label).toThrow();
      expect(repository.findByMessageId(message.messageId), label).toBeUndefined();
    }
    repository.insert(message);
    for (const [label, row] of invalid) {
      expect(() => repository.update({ ...row, updatedAt: FINAL_AT }), label).toThrow();
      expect(repository.findByMessageId(message.messageId), label).toEqual(message);
      expect(repository.openOf(SEAT), label).toEqual([message]);
    }
  });
}

/** The behavior every TurnInboxRepository adapter must show, SQLite included (35-durable-turn-inbox.md section 3). */
export function runTurnInboxRepositoryContract(name: string, create: CreateTurnInboxRepository): void {
  describe(`${name} keeps the turn inbox repository contract`, () => {
    defineInsertTests(create);
    defineUpdateTests(create);
    definePipeFactsTests(create);
    defineRefusalTests(create);
    defineOverTests(create);
    defineOpenTests(create);
    definePruneTests(create);
  });
}
