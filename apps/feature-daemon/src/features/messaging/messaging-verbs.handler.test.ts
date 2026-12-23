import { expect, test } from "bun:test";
import { sendFailureOf, unknownMessageFailure } from "./messaging-verbs.handler.ts";

test("the same reason distinguishes a malformed send from lookup of an unissued id by wire code", () => {
  const reason = "unknown message id";
  expect(unknownMessageFailure()).toEqual({ code: "BACKEND_DENIED", reason });
  expect(sendFailureOf({ kind: "malformed", reason })).toEqual({ code: "MALFORMED", reason });
  expect(sendFailureOf({ kind: "malformed", reason: "text must not be empty" })).toEqual({
    code: "MALFORMED",
    reason: "text must not be empty",
  });
});
