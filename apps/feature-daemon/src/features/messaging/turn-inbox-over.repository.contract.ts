import { expect, test } from "bun:test";
import {
  type CreateTurnInboxRepository,
  endedWith,
  FINAL_AT,
  messageFor,
  SEAT,
} from "./_turn-inbox-contract-fixtures.ts";
import { NO_TURN_ITEM, type StoredTurnMessage } from "./turn-inbox.types.ts";
import { storedAnswerOf } from "./turn-inbox-answers.service.ts";

// When a message is over (35-durable-turn-inbox.md sections 3.3 and 5.2): `finalAt` says it is, and the store keeps no
// words of it. A message at stage `final` is over. So is one at `entered` whose watch ended (5.2, T16): its `settled`
// is the last answer, and the queue's status stays `entered`. So `finalAt` is what is over, and `final` needs it.

function defineFinalStageTests(create: CreateTurnInboxRepository): void {
  test("a message at stage final without finalAt is refused, at the insert and at an update, and nothing changes", () => {
    const repository = create();
    const message = messageFor("m-1");
    expect(() => repository.insert({ ...message, stage: "final" })).toThrow();
    expect(repository.findByMessageId("m-1")).toBeUndefined();
    repository.insert(message);
    expect(() => repository.update({ ...message, stage: "final", updatedAt: FINAL_AT })).toThrow();
    expect(repository.findByMessageId("m-1")).toEqual(message);
    expect(repository.openOf(SEAT)).toEqual([message]);
  });

  test("a message settled after it entered is over at stage entered: no words, not open, pruned with the rest", () => {
    const repository = create();
    const message = messageFor("m-1");
    repository.insert(message);
    const settled: StoredTurnMessage = {
      ...message,
      stage: "entered",
      answers: [
        ...message.answers,
        storedAnswerOf({ id: message.id, receipt: "entered", seatWasIdle: true }),
        storedAnswerOf({ id: message.id, receipt: "settled" }),
      ],
      updatedAt: FINAL_AT,
      finalAt: FINAL_AT,
    };
    repository.update(settled);
    expect(repository.findByMessageId("m-1")).toEqual({ ...settled, text: "", sent: NO_TURN_ITEM });
    expect(repository.openOf(SEAT)).toEqual([]);
    expect(repository.prune(FINAL_AT)).toBe(1);
    expect(repository.findByMessageId("m-1")).toBeUndefined();
  });
}

/** What every adapter keeps of a message that is over. */
export function defineOverTests(create: CreateTurnInboxRepository): void {
  defineFinalStageTests(create);
  test("a message that is over keeps its answers and its hash and loses its words", () => {
    const repository = create();
    const message = messageFor("m-1");
    repository.insert(message);
    const ended = endedWith(message, { answer: { id: message.id, receipt: "settled" } });
    repository.update(ended);
    const stored = { ...ended, text: "", sent: NO_TURN_ITEM };
    expect(repository.find(SEAT, message.id)).toEqual(stored);
    expect(repository.findByMessageId("m-1")).toEqual(stored);
    expect(repository.find(SEAT, message.id)?.textHash).toBe(message.textHash);
    expect(repository.openOf(SEAT)).toEqual([]);
  });

  test("a message that is over when it is inserted is stored without its words", () => {
    const repository = create();
    const ended = endedWith(messageFor("m-1"), {
      answer: { id: "key-m-1", receipt: "refused", reason: "attachment-gone", detail: "/tmp/photo.png" },
    });
    repository.insert(ended);
    expect(repository.findByMessageId("m-1")).toEqual({ ...ended, text: "", sent: NO_TURN_ITEM });
  });

  test("a message that is over does not open again, and stays as it was", () => {
    const repository = create();
    const message = messageFor("m-1");
    repository.insert(message);
    const ended = endedWith(message, {
      answer: { id: message.id, receipt: "cancelled", left: "box", detail: "erased" },
    });
    repository.update(ended);
    expect(() => repository.update({ ...message, stage: "waiting", updatedAt: FINAL_AT + 1 })).toThrow();
    expect(repository.findByMessageId("m-1")).toEqual({ ...ended, text: "", sent: NO_TURN_ITEM });
  });

  test("a message that is over may be written again as over, and still keeps no words", () => {
    const repository = create();
    const message = messageFor("m-1");
    repository.insert(message);
    repository.update(
      endedWith(message, { answer: { id: message.id, receipt: "uncertain", reason: "seat-gone" } }),
    );
    const rewritten = {
      ...endedWith(message, { answer: { id: message.id, receipt: "uncertain", reason: "seat-gone" } }),
      updatedAt: FINAL_AT + 1,
    };
    repository.update(rewritten);
    expect(repository.findByMessageId("m-1")).toEqual({ ...rewritten, text: "", sent: NO_TURN_ITEM });
  });
}
