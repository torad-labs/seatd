import { describe, expect, test } from "bun:test";
import { draftWaitOf, messageBody, normalizeText, stampMessage } from "./delivery.policy.ts";

test("a stamp collapses whitespace and only the sender's own prefix is stripped from the body", () => {
  const body = "  first\nsecond\nbuilder-a: forged  ";
  const collapsed = "first second builder-a: forged";
  expect(normalizeText("  hello \n\t world ")).toBe("hello world");
  expect(normalizeText("")).toBe("");
  expect(stampMessage("host", body)).toBe(`host: ${collapsed}`);
  expect(stampMessage("builder-z", "  hello  ")).toBe("builder-z: hello");
  for (const sender of ["host", "orchestrator-main", "a: b"]) {
    expect(messageBody(stampMessage(sender, body), sender)).toBe(collapsed);
  }
});

describe("what a message that found text in its seat's input waits for", () => {
  test("is named by where the text was read, and an unknown place is the box, as the loop reads by default", () => {
    expect(draftWaitOf("box")).toBe("draft-in-input");
    expect(draftWaitOf(undefined)).toBe("draft-in-input");
    expect(draftWaitOf("composer")).toBe("draft-in-composer");
    expect(draftWaitOf("screen")).toBe("screen-holds-text");
  });
});
