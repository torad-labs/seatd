import { describe, expect, test } from "bun:test";
import { runRows as runArgumentRows } from "./_verb-argument-rows.ts";
import { accepts, refusal, runRows, without } from "./_verb-result-rows.ts";
import type { JsonObject } from "./json-value.types.ts";
import { INBOX_STATUS_VERB, type InboxStatusResult, inboxStatusJson } from "./verb-inbox-status.ts";

/*
 * `inboxStatus` on the wire (35-durable-turn-inbox.md section 6.4): a seat and an id, and the item's stored answers
 * with its words while it is not over, or `unknown-id` with `durable: true`.
 */

const ACCEPTED: JsonObject = { id: "m1", receipt: "accepted", ahead: 0, from: "chat-app", durable: true };
const ITEM: JsonObject = {
  text: "Ship it.",
  attachments: [{ path: "/tmp/photo.png", name: "photo.png" }, { path: "/tmp/notes.txt" }],
  at: "2026-11-24T18:02:11.412Z",
};
const FOUND: JsonObject = { seat: "eli", id: "m1", answers: [ACCEPTED], item: ITEM };
const FOUND_READ: InboxStatusResult = {
  kind: "found",
  seat: "eli",
  id: "m1",
  answers: [ACCEPTED],
  sent: {
    text: "Ship it.",
    attachments: [{ path: "/tmp/photo.png", name: "photo.png" }, { path: "/tmp/notes.txt" }],
    at: "2026-11-24T18:02:11.412Z",
  },
};

describe("inboxStatus's arguments", () => {
  runArgumentRows(INBOX_STATUS_VERB.parseArguments, [
    {
      name: "a seat and an id",
      args: { seat: "eli", id: "m1" },
      expected: accepts({ seat: "eli", id: "m1" }),
    },
    { name: "no seat", args: { id: "m1" }, expected: refusal("missing seat") },
    { name: "no id", args: { seat: "eli" }, expected: refusal("missing id") },
    { name: "an empty id", args: { seat: "eli", id: "" }, expected: refusal("id must not be empty") },
  ]);
});

describe("inboxStatus's reply", () => {
  runRows(INBOX_STATUS_VERB.readResult, [
    { name: "an item not over, with its words and files", result: FOUND, expected: accepts(FOUND_READ) },
    {
      name: "an item that is over: its answers and no words",
      result: without(FOUND, "item"),
      expected: accepts({ ...FOUND_READ, sent: undefined }),
    },
    {
      name: "an id the store does not hold",
      result: { refused: "unknown-id", durable: true },
      expected: accepts({ kind: "refused", reason: "unknown-id" }),
    },
    { name: "no answers", result: without(FOUND, "answers"), expected: refusal("reply has no answers") },
    {
      name: "an answer with no receipt",
      result: { ...FOUND, answers: [{ id: "m1" }] },
      expected: refusal("reply holds an answer with no receipt"),
    },
    {
      name: "an item with no time",
      result: { ...FOUND, item: without(ITEM, "at") },
      expected: refusal("reply's item needs text, attachments and at"),
    },
    {
      name: "a file with no path",
      result: { ...FOUND, item: { ...ITEM, attachments: [{ name: "x" }] } },
      expected: refusal("reply's item holds an attachment with no path"),
    },
  ]);

  test("what the daemon writes reads back as it was", () => {
    const refused: InboxStatusResult = { kind: "refused", reason: "unknown-id" };
    for (const result of [FOUND_READ, { ...FOUND_READ, sent: undefined }, refused]) {
      expect(INBOX_STATUS_VERB.readResult(inboxStatusJson(result))).toEqual({ ok: true, value: result });
    }
    expect(inboxStatusJson(refused)).toEqual({ refused: "unknown-id", durable: true });
  });
});
