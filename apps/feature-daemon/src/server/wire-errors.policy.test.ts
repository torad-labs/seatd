import { expect, test } from "bun:test";
import { observerCapFailure, tokenRefusalFailure } from "./wire-errors.policy.ts";

// The socket tests assert the errors produced by live connections. These cover legacy or full-cap paths.
test("a replayed token is denied with the legacy text", () => {
  expect(tokenRefusalFailure("alreadyConnected")).toEqual({
    code: "PRINCIPAL_DENIED",
    reason: "token already has an active connection",
  });
});

test("the observer denial identifies both the exhausted cap and its seat", () => {
  expect(observerCapFailure("crowded", false)).toEqual({
    code: "BACKEND_DENIED",
    reason: "observer cap reached: crowded",
  });
  expect(observerCapFailure("crowded", true)).toEqual({
    code: "BACKEND_DENIED",
    reason: "screen observer cap reached: crowded",
  });
});
