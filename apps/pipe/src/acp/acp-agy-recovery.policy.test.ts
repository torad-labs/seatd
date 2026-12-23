import { expect, test } from "bun:test";
import { isBackendDrop, noticeIn } from "./acp-agy-recovery.policy.ts";

/*
 * Which text is `agy` saying that its backend dropped a call. A turn is asked to go on by this alone, and what it says
 * yes to is kept from Desktop, so a model's words are never taken for it.
 */

const NOT_FOUND = "NOT_FOUND (code 404): Requested entity was not found.";

test.each([
  NOT_FOUND,
  "UNAVAILABLE (code 503): The service is currently unavailable.",
  "INTERNAL (code 500)",
  "DEADLINE_EXCEEDED (code 504): upstream timeout",
  "upstream connect error or disconnect/reset before headers. reset reason: overflow",
])("a call dropped by the backend can be made again: %s", (words) => {
  expect(isBackendDrop(`\n⚠ ${words}\n`)).toBe(true);
});

test.each([
  "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 38m51s.",
  "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
  "The response was blocked by content safety filters.",
  "INTERNAL (code 500): PERMISSION_DENIED (code 403)",
])("another failure is agy's notice, but no dropped call: %s", (words) => {
  expect(noticeIn(`\n⚠ ${words}\n`)).toBe(words);
  expect(isBackendDrop(`\n⚠ ${words}\n`)).toBe(false);
});

test("agy's notice that it gave up trying again has a second line, and is no dropped call either", () => {
  const words = "The model output could not be generated.\nOutput retries exhausted after 4 attempts";
  expect(noticeIn(`\n⚠ ${words}\n`)).toBe(words);
  expect(isBackendDrop(`\n⚠ ${NOT_FOUND}\nOutput retries exhausted after 4 attempts\n`)).toBe(false);
});

test.each([
  ["with no empty line before it", `⚠ ${NOT_FOUND}\n`],
  ["with no end to its line", `\n⚠ ${NOT_FOUND}`],
  ["with words before it", `It says:\n⚠ ${NOT_FOUND}\n`],
  ["with words after it", `\n⚠ ${NOT_FOUND}\nTry again.\n`],
  [
    "with words after its last line",
    `\n⚠ ${NOT_FOUND}\nOutput retries exhausted after 4 attempts\nTry again.\n`,
  ],
  ["an empty line alone", "\n"],
])("a model's words are no notice: %s", (_what, text) => {
  expect(noticeIn(text)).toBeUndefined();
  expect(isBackendDrop(text)).toBe(false);
});
