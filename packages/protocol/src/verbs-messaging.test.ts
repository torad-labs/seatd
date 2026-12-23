import { describe, expect, test } from "bun:test";
import { parseSendMessage } from "./verbs-messaging.ts";

test("terminal delivery is opt-in; malformed choices never fall back to the default", () => {
  const message = { seat: "builder-a", text: "hello" };
  expect(parseSendMessage(message)).toEqual({
    ok: true,
    value: { ...message, idempotencyKey: undefined, delivery: undefined, verbatim: undefined },
  });
  expect(parseSendMessage({ ...message, delivery: "terminal" })).toEqual({
    ok: true,
    value: { ...message, idempotencyKey: undefined, delivery: "terminal", verbatim: undefined },
  });
  expect(parseSendMessage({ ...message, delivery: "claudePeer" })).toEqual({
    ok: false,
    error: { code: "MALFORMED", reason: "delivery must be terminal" },
  });
  expect(parseSendMessage({ ...message, delivery: 7 })).toEqual({
    ok: false,
    error: { code: "MALFORMED", reason: "delivery must be a string" },
  });
});

describe("sendMessage verbatim", () => {
  test("verbatim true is carried, the text as given, newlines included", () => {
    expect(parseSendMessage({ seat: "builder-a", text: "one\ntwo", verbatim: true })).toMatchObject({
      ok: true,
      value: { seat: "builder-a", text: "one\ntwo", verbatim: true },
    });
  });

  test("a verbatim that is not a boolean is refused rather than read as a stamped message", () => {
    expect(parseSendMessage({ seat: "builder-a", text: "hello", verbatim: "yes" })).toMatchObject({
      ok: false,
      error: { code: "MALFORMED" },
    });
  });
});
