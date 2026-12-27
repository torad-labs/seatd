import { expect, test } from "bun:test";
import { isBackendDrop } from "./acp-agy-recovery.policy.ts";
import replies from "./acp-agy-reply-contract.json" with { type: "json" };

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
    "agent executor error: generating and executing: UNAVAILABLE (code 503): The service is currently unavailable.",
    "agent executor error: generating and executing: A response attempt was discarded due to a generation error\nOutput retries exhausted after 4 attempts",
    "A response attempt was discarded because it contained an improperly formatted function call\nOutput retries exhausted after 4 attempts",
  ]) {
    expect(isBackendDrop({ message, canRetry: false }), message).toBe(true);
  }
});

test("a failure that does not pass is no dropped call, though agy says it may work later", () => {
  for (const message of [
    "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 38m51s.",
    "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
    "INTERNAL (code 500): PERMISSION_DENIED (code 403)",
    "agent executor error: generating and executing: A response attempt was blocked by content safety filters: The model output could not be generated.\nOutput retries exhausted after 4 attempts",
  ]) {
    expect(isBackendDrop({ message, canRetry: true }), message).toBe(false);
  }
});

test("the CLI preserves the shared Splice and seatd discarded-reply contract", () => {
  for (const reply of replies) {
    expect(isBackendDrop({ message: reply.message, canRetry: false }), reply.message).toBe(reply.continue);
  }
});
