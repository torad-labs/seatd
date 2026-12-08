import { describe, expect, test } from "bun:test";
import { plainProfileOf } from "#features/harnesses/harness-catalog.policy.ts";
import { inputKindOf } from "#features/harnesses/input-composer.policy.ts";
import { harnessCatalogFrom } from "./harness-profile-config.ts";

// What seatd reads as a seat's input under the profiles it ships: it names the reason a message fails with when
// that input holds text, and so what its sender is told to do about it.

function shipped(provider: string): ReturnType<typeof plainProfileOf> | undefined {
  const catalog = harnessCatalogFrom("[]");
  if (!catalog.ok) {
    throw new Error(catalog.error);
  }
  return catalog.value.profileOf(provider);
}

describe("what is read as a seat's input", () => {
  test("Claude Code draws an input box, so its box is read", () => {
    expect(inputKindOf(shipped("claude"))).toBe("box");
  });

  test("Codex draws a composer and no box, so its composer is read", () => {
    expect(inputKindOf(shipped("codex"))).toBe("composer");
  });

  test("a program with no profile of its own, or none at all, is read whole", () => {
    expect(inputKindOf(plainProfileOf("quill"))).toBe("screen");
    expect(inputKindOf(undefined)).toBe("screen");
  });
});
