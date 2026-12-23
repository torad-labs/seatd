import { describe, expect, test } from "bun:test";
import type { InboxMessageAnswer } from "@seatd/protocol/inbox";
import { answerOf, storedAnswerOf } from "./turn-inbox-answers.service.ts";

describe("a turn inbox answer between the wire and the store", () => {
  test("every non-refusal receipt retains its full payload and requires its message id", () => {
    const answers: readonly InboxMessageAnswer[] = [
      { id: "m1", receipt: "accepted", ahead: 0, from: "host" },
      { id: "m1", receipt: "held", reason: "busy", since: "s" },
      { id: "m1", receipt: "entering" },
      { id: "m1", receipt: "entered", seatWasIdle: false },
      { id: "m1", receipt: "settled" },
      { id: "m1", receipt: "unconfirmed", reason: "watch-expired" },
      { id: "m1", receipt: "uncertain", reason: "seat-gone", detail: "seatd restarted" },
      { id: "m1", receipt: "returned" },
      { id: "m1", receipt: "handled-at-desk" },
      { id: "m1", receipt: "cancelled", left: "dropped" },
    ];
    for (const answer of answers) {
      const stored = storedAnswerOf(answer);
      expect(stored, answer.receipt).toBe(JSON.stringify(answer));
      expect(answerOf(stored), answer.receipt).toEqual(answer);
      const extended = { ...answer, durable: true };
      expect<unknown>(answerOf(JSON.stringify(extended)), answer.receipt).toEqual(extended);
      const noId = JSON.stringify({ ...answer, id: undefined });
      expect(() => answerOf(noId), answer.receipt).toThrow("not a message answer");
    }
  });

  test("a refusal can even replay a line whose id could not be read", () => {
    const refused = { receipt: "refused", reason: "attachment-gone", detail: "/tmp/photo.png" } as const;
    expect(answerOf(storedAnswerOf(refused))).toEqual(refused);
    expect(storedAnswerOf({ ...refused, detail: undefined })).toBe(
      '{"receipt":"refused","reason":"attachment-gone"}',
    );
    const identified = { ...refused, id: "m1" };
    expect(answerOf(storedAnswerOf(identified))).toEqual(identified);
  });

  test("invalid JSON is distinguished from malformed receipt data", () => {
    expect(() => answerOf("not json")).toThrow("not valid JSON");
    expect(() => answerOf("[]")).toThrow("not a message answer");
    expect(() => answerOf('{"id":"m1"}')).toThrow("not a message answer");
    expect(() => answerOf('{"id":"m1","receipt":"delivered"}')).toThrow("not a message answer");

    expect(() => answerOf('{"id":"m1","receipt":"accepted","ahead":"0","from":"host"}')).toThrow(
      "not a message answer",
    );
    expect(() => answerOf('{"id":"m1","receipt":"cancelled","left":"desk"}')).toThrow("not a message answer");
  });
});
