import { expect, test } from "bun:test";
import { isBackendDrop } from "./acp-agy-recovery.policy.ts";

/*
 * Which of `agy`'s failures is a call its backend dropped, which can be made again: by `agy`'s own word of it, or by
 * the words of a failure known to pass. What cannot pass within a turn is none, whatever `agy` says of it.
 */

test("a failure agy says may work later is a dropped call", () => {
  const message = "There was a network issue connecting to the server, please try again.";
  expect(isBackendDrop({ message, canRetry: true })).toBe(true);
  expect(isBackendDrop({ message, canRetry: false })).toBe(false);
});

test("a failure known to pass is a dropped call, whatever agy says of it", () => {
  for (const message of [
    "NOT_FOUND (code 404): Requested entity was not found.",
    "UNAVAILABLE (code 503): The service is currently unavailable.",
    "INTERNAL (code 500)",
    "DEADLINE_EXCEEDED (code 504): upstream timeout",
    "upstream connect error or disconnect/reset before headers. reset reason: overflow",
  ]) {
    expect(isBackendDrop({ message, canRetry: false }), message).toBe(true);
  }
});

test("a failure that does not pass is no dropped call, though agy says it may work later", () => {
  for (const message of [
    "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 38m51s.",
    "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
    "INTERNAL (code 500): PERMISSION_DENIED (code 403)",
  ]) {
    expect(isBackendDrop({ message, canRetry: true }), message).toBe(false);
  }
});
