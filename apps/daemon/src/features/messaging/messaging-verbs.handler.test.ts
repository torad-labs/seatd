import { expect, test } from "bun:test";
import { sendFailureOf } from "./messaging-verbs.handler.ts";

test("a malformed send is refused MALFORMED with its own reason", () => {
  const reason = "text must not be empty";
  expect(sendFailureOf({ kind: "malformed", reason })).toEqual({ code: "MALFORMED", reason });
});
