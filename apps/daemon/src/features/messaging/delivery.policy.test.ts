import { describe, expect, test } from "bun:test";
import {
  collapseWhitespace,
  DRAFT_IN_COMPOSER,
  DRAFT_IN_INPUT,
  draftWaitOf,
  failureKindOf,
  messageBody,
  normalizedHash,
  normalizeText,
  SCREEN_HOLDS_TEXT,
  stampMessage,
  UNSTYLED_COMPOSER,
  UNSTYLED_INPUT_BOX,
} from "./delivery.policy.ts";

test("a stamp collapses whitespace and only the sender's own prefix is stripped from the body", () => {
  const body = "  first\nsecond\nbuilder-a: forged  ";
  const collapsed = "first second builder-a: forged";
  expect(collapseWhitespace(body)).toBe(collapsed);
  expect(normalizeText("  hello \n\t world ")).toBe("hello world");
  expect(normalizeText("")).toBe("");
  expect(stampMessage("host", body)).toBe(`host: ${collapsed}`);
  expect(stampMessage("builder-z", "  hello  ")).toBe("builder-z: hello");
  for (const sender of ["host", "orchestrator-main", "a: b"]) {
    expect(messageBody(stampMessage(sender, body), sender)).toBe(collapsed);
  }
});

test("normalizedHash is the normalized stamped text", () => {
  expect(normalizedHash("host: first second")).toBe("host: first second");
  expect(normalizedHash("host:  first   second  ")).toBe("host: first second");
});

describe("what a message that found text in its seat's input waits for", () => {
  test("is named by where the text was read, and an unknown place is the box, as the loop reads by default", () => {
    expect(draftWaitOf("box")).toBe("draft-in-input");
    expect(draftWaitOf(undefined)).toBe("draft-in-input");
    expect(draftWaitOf("composer")).toBe("draft-in-composer");
    expect(draftWaitOf("screen")).toBe("screen-holds-text");
  });
});

describe("the kind a failed message is named by", () => {
  test("every reason that sent the seat nothing has one", () => {
    const kinds = [
      [SCREEN_HOLDS_TEXT, "screen-holds-text"],
      [DRAFT_IN_INPUT, "draft-in-input"],
      [UNSTYLED_INPUT_BOX, "draft-in-input"],
      [DRAFT_IN_COMPOSER, "draft-in-composer"],
      [UNSTYLED_COMPOSER, "draft-in-composer"],
    ] as const;
    for (const [reason, kind] of kinds) {
      expect(reason).toEndWith("nothing pasted");
      expect(failureKindOf(reason)).toBe(kind);
    }
  });

  test("a failure that may have typed something has no kind", () => {
    for (const reason of ["modal-held", "submit threw", "paste marker in text", undefined]) {
      expect(failureKindOf(reason)).toBeNull();
    }
  });
});
