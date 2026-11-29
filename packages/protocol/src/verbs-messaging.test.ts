import { describe, expect, test } from "bun:test";
import { parseSendMessage } from "./verbs-messaging.ts";

describe("sendMessage delivery choice", () => {
  test("omitting delivery leaves the existing default unset", () => {
    expect(parseSendMessage({ seat: "builder-a", text: "hello" })).toEqual({
      ok: true,
      value: {
        seat: "builder-a",
        text: "hello",
        idempotencyKey: undefined,
        delivery: undefined,
        verbatim: undefined,
      },
    });
  });

  test("terminal is the supported explicit delivery", () => {
    expect(parseSendMessage({ seat: "builder-a", text: "hello", delivery: "terminal" })).toEqual({
      ok: true,
      value: {
        seat: "builder-a",
        text: "hello",
        idempotencyKey: undefined,
        delivery: "terminal",
        verbatim: undefined,
      },
    });
  });

  test("an unsupported choice is a malformed request", () => {
    expect(parseSendMessage({ seat: "builder-a", text: "hello", delivery: "claudePeer" })).toEqual({
      ok: false,
      error: { code: "MALFORMED", reason: "delivery must be terminal" },
    });
  });

  test("a non-string choice is refused instead of treated as the default", () => {
    expect(parseSendMessage({ seat: "builder-a", text: "hello", delivery: 7 })).toEqual({
      ok: false,
      error: { code: "MALFORMED", reason: "delivery must be a string" },
    });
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
