import { describe, expect, test } from "bun:test";
import type { InboxMessageAnswer } from "@seatd/protocol/inbox";
import { answerOf, storedAnswerOf } from "./turn-inbox-answers.service.ts";

const EVERY_RECEIPT: readonly InboxMessageAnswer[] = [
  { id: "m1", receipt: "accepted", ahead: 2, from: "chat-app" },
  { id: "m1", receipt: "held", reason: "draft-in-box", since: "2026-11-24T18:02:12.030Z", detail: "a draft" },
  { id: "m1", receipt: "entering" },
  { id: "m1", receipt: "entered", seatWasIdle: false },
  { id: "m1", receipt: "settled" },
  { id: "m1", receipt: "unconfirmed", reason: "watch-expired" },
  { id: "m1", receipt: "uncertain", reason: "seat-gone", detail: "seatd restarted" },
  { id: "m1", receipt: "returned" },
  { id: "m1", receipt: "handled-at-desk" },
  { id: "m1", receipt: "cancelled", left: "dropped" },
  { id: "m1", receipt: "refused", reason: "attachment-gone", detail: "/tmp/photo.png" },
];

describe("a turn inbox answer between the wire and the store", () => {
  test.each(EVERY_RECEIPT)("a %o answer comes back from the store as it was written", (answer) => {
    expect(answerOf(storedAnswerOf(answer))).toEqual(answer);
  });

  test("an answer is stored as the wire writes it, with no undefined field", () => {
    expect(storedAnswerOf({ id: "m1", receipt: "held", reason: "busy", since: "s", detail: undefined })).toBe(
      '{"id":"m1","receipt":"held","reason":"busy","since":"s"}',
    );
  });

  test("a field a later revision of the inbox adds is kept", () => {
    expect<unknown>(
      answerOf('{"id":"m1","receipt":"accepted","ahead":0,"from":"host","durable":true}'),
    ).toEqual({
      id: "m1",
      receipt: "accepted",
      ahead: 0,
      from: "host",
      durable: true,
    });
  });

  test.each([
    "not json",
    "[]",
    '{"id":"m1"}',
    '{"id":"m1","receipt":"delivered"}',
    '{"id":"m1","receipt":"accepted","ahead":"0","from":"host"}',
    '{"id":"m1","receipt":"cancelled","left":"desk"}',
    '{"receipt":"held","reason":"busy","since":"s"}',
  ])("%s is no answer this daemon stored, and reading it throws", (stored) => {
    expect(() => answerOf(stored)).toThrow();
  });
});
