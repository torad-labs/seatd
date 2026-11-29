import { describe, expect, test } from "bun:test";
import { sendFailureOf, unknownMessageFailure } from "./messaging-verbs.handler.ts";

describe("messaging failures", () => {
  test("a malformed message keeps the service's reason", () => {
    expect(sendFailureOf({ kind: "malformed", reason: "text must not be empty" })).toEqual({
      code: "MALFORMED",
      reason: "text must not be empty",
    });
  });
  test("an unknown message id is a backend refusal", () => {
    expect(unknownMessageFailure()).toEqual({ code: "BACKEND_DENIED", reason: "unknown message id" });
  });
});
