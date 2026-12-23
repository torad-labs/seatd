import { describe, expect, test } from "bun:test";
import { accepts, refusal, without } from "./_verb-result-rows.ts";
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
  test("an item is addressed by seat and id together", () => {
    const address = { seat: "eli", id: "m1" };
    expect<unknown>(INBOX_STATUS_VERB.parseArguments(address)).toEqual(accepts(address));
    expect<unknown>(INBOX_STATUS_VERB.parseArguments({ id: "m1" })).toEqual(refusal("missing seat"));
    expect<unknown>(INBOX_STATUS_VERB.parseArguments({ seat: "eli" })).toEqual(refusal("missing id"));
    expect<unknown>(INBOX_STATUS_VERB.parseArguments({ seat: "eli", id: "" })).toEqual(
      refusal("id must not be empty"),
    );
  });
});

describe("inboxStatus's reply", () => {
  test("a partial answer or item invalidates the whole record, including a corrupt tail", () => {
    const read = INBOX_STATUS_VERB.readResult;
    expect<unknown>(read(without(FOUND, "answers"))).toEqual(refusal("reply has no answers"));
    expect<unknown>(read({ ...FOUND, answers: [ACCEPTED, { id: "m1" }] })).toEqual(
      refusal("reply holds an answer with no receipt"),
    );
    for (const field of Object.keys(ITEM)) {
      expect<unknown>(read({ ...FOUND, item: without(ITEM, field) }), field).toEqual(
        refusal("reply's item needs text, attachments and at"),
      );
    }
    const corrupt = { ...ITEM, attachments: [{ path: "/tmp/a" }, { name: "x" }] };
    expect<unknown>(read({ ...FOUND, item: corrupt })).toEqual(
      refusal("reply's item holds an attachment with no path"),
    );
  });

  test("the wire calls pending text item and leaves it out once the turn is over", () => {
    const refused: InboxStatusResult = { kind: "refused", reason: "unknown-id" };
    const done = { ...FOUND_READ, sent: undefined };
    expect(inboxStatusJson(FOUND_READ)).toEqual(FOUND);
    expect<unknown>(INBOX_STATUS_VERB.readResult(FOUND)).toEqual(accepts(FOUND_READ));
    expect(inboxStatusJson(done)).toEqual(without(FOUND, "item"));
    expect<unknown>(INBOX_STATUS_VERB.readResult(inboxStatusJson(done))).toEqual(accepts(done));
    expect(inboxStatusJson(refused)).toEqual({ refused: "unknown-id", durable: true });
    expect<unknown>(INBOX_STATUS_VERB.readResult(inboxStatusJson(refused))).toEqual(accepts(refused));
  });
});
