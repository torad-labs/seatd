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

export function defineOverTests(create: CreateTurnInboxRepository): void {
  test("a final timestamp seals the words but keeps the receipts, even for a settled Enter", () => {
    const repository = create();
    const message = messageFor("m-1");
    const { id } = message;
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

    const cases = [
      ["settled after enter", settled],
      ["settled as final", endedWith(message, { answer: { id, receipt: "settled" } })],
      [
        "refused at admission",
        endedWith(message, {
          answer: { id, receipt: "refused", reason: "attachment-gone", detail: "/tmp/photo.png" },
        }),
      ],
      [
        "cancelled",
        endedWith(message, { answer: { id, receipt: "cancelled", left: "box", detail: "erased" } }),
      ],
      ["uncertain", endedWith(message, { answer: { id, receipt: "uncertain", reason: "seat-gone" } })],
    ] as const;
    for (const [label, ended] of cases) {
      if (label === "refused at admission") {
        repository.insert(ended);
      } else {
        repository.insert(message);
        repository.update(ended);
      }
      const stored = { ...ended, text: "", sent: NO_TURN_ITEM };
      expect(repository.find(SEAT, id), label).toEqual(stored);
      expect(repository.findByMessageId(message.messageId), label).toEqual(stored);
      expect(repository.openOf(SEAT), label).toEqual([]);
      expect(() => repository.update({ ...message, updatedAt: FINAL_AT + 1 }), label).toThrow();
      expect(repository.findByMessageId(message.messageId), label).toEqual(stored);
      repository.update({ ...ended, updatedAt: FINAL_AT + 1 });
      expect(repository.findByMessageId(message.messageId), label).toEqual({
        ...stored,
        updatedAt: FINAL_AT + 1,
      });
      expect(repository.prune(FINAL_AT), label).toBe(1);
      expect(repository.findByMessageId(message.messageId), label).toBeUndefined();
    }
  });
}
