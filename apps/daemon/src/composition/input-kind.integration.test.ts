import { expect, test } from "bun:test";
import { builtInProfileOf } from "#features/harnesses/configured-profile.policy.ts";
import { plainProfileOf } from "#features/harnesses/harness-catalog.policy.ts";
import { inputKindOf } from "#features/harnesses/input-composer.policy.ts";

// What seatd reads as a seat's input under the profiles it ships: it names the reason a message fails with when
// that input holds text, and so what its sender is told to do about it.

test("input comes from a box or composer only when the shipped profile identifies one", () => {
  expect(inputKindOf(builtInProfileOf("claude"))).toBe("box");
  expect(inputKindOf(builtInProfileOf("codex"))).toBe("composer");
  expect(inputKindOf(plainProfileOf("quill"))).toBe("screen");
  expect(inputKindOf(undefined)).toBe("screen");
});
