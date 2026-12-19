import { describe, expect, test } from "bun:test";
import {
  collapseWhitespace,
  DRAFT_IN_COMPOSER,
  DRAFT_IN_INPUT,
  draftReasonOf,
  failureKindOf,
  MIN_MATCH_LENGTH,
  MODAL_HOLD_WINDOW_MS,
  messageBody,
  normalizedHash,
  normalizeText,
  SCREEN_HOLDS_TEXT,
  stampMessage,
  UNSTYLED_COMPOSER,
  UNSTYLED_INPUT_BOX,
} from "./delivery.policy.ts";

/** What 15-fleet-commands.md fixes: a body of at least four characters (§4.4), a modal held for 20 seconds (§4.5). */
const DOC_MIN_MATCH_LENGTH = 4;
const DOC_MODAL_HOLD_WINDOW_MS = 20_000;

describe("delivery policy stamping and normalization", () => {
  test("collapseWhitespace collapses every run of whitespace including newlines", () => {
    expect(collapseWhitespace("a\t\na  \t b\n\nc")).toBe("a a b c");
    expect(collapseWhitespace("  hello   world  ")).toBe("hello world");
    expect(collapseWhitespace("first\nsecond\nbuilder-a: forged")).toBe("first second builder-a: forged");
  });

  test("normalizeText trims and collapses", () => {
    expect(normalizeText("  hello \n\t world ")).toBe("hello world");
    expect(normalizeText("")).toBe("");
  });

  test("stampMessage prefixes sender and collapses body", () => {
    expect(stampMessage("host", "first\nsecond")).toBe("host: first second");
    expect(stampMessage("builder-z", "  hello  ")).toBe("builder-z: hello");
  });

  test("the body is the caller's text after its sender's stamp, whatever the sender's name holds", () => {
    expect(messageBody(stampMessage("host", "  ok "), "host")).toBe("ok");
    expect(messageBody(stampMessage("orchestrator-main", "y"), "orchestrator-main")).toBe("y");
    expect(messageBody(stampMessage("a: b", "go"), "a: b")).toBe("go");
  });

  test("normalizedHash is the normalized stamped text", () => {
    expect(normalizedHash("host: first second")).toBe("host: first second");
    expect(normalizedHash("host:  first   second  ")).toBe("host: first second");
  });

  test("constants match doc 15", () => {
    expect(MIN_MATCH_LENGTH).toBe(DOC_MIN_MATCH_LENGTH);
    expect(MODAL_HOLD_WINDOW_MS).toBe(DOC_MODAL_HOLD_WINDOW_MS);
  });
});

describe("the reason a message that found text in its seat's input fails with, and the kind it is named by", () => {
  test("each place the text was read from has its own reason and kind, and every kind says nothing was pasted", () => {
    const cases = [
      ["box", "draft-in-input"],
      ["composer", "draft-in-composer"],
      ["screen", "screen-holds-text"],
    ] as const;
    for (const [input, kind] of cases) {
      const reason = draftReasonOf(input);
      expect(reason).toEndWith("nothing pasted");
      expect(failureKindOf(reason)).toBe(kind);
    }
    expect(new Set(cases.map(([input]) => draftReasonOf(input))).size).toBe(cases.length);
  });

  test("a seat whose input kind is not known is read as the box, which is what the loop reads by default", () => {
    expect(draftReasonOf(undefined)).toBe(DRAFT_IN_INPUT);
    expect(draftReasonOf(undefined, { hasScreenStyles: true })).toBe(DRAFT_IN_INPUT);
    expect(draftReasonOf(undefined, { hasScreenStyles: false })).toBe(UNSTYLED_INPUT_BOX);
    expect(draftReasonOf(undefined, { hasScreenStyles: undefined })).toBe(DRAFT_IN_INPUT);
  });

  test("an unstyled screen says a suggestion and a draft look alike while keeping its failure kind", () => {
    const cases = [
      ["box", DRAFT_IN_INPUT, UNSTYLED_INPUT_BOX, "draft-in-input"],
      ["composer", DRAFT_IN_COMPOSER, UNSTYLED_COMPOSER, "draft-in-composer"],
    ] as const;
    for (const [input, styledReason, unstyledReason, kind] of cases) {
      expect(draftReasonOf(input, { hasScreenStyles: true })).toBe(styledReason);
      expect(draftReasonOf(input, { hasScreenStyles: undefined })).toBe(styledReason);
      expect(draftReasonOf(input, { hasScreenStyles: false })).toBe(unstyledReason);
      expect(unstyledReason).toContain("no styles");
      expect(unstyledReason).toContain("suggestion and a draft look alike");
      expect(unstyledReason).toEndWith("nothing pasted");
      expect(failureKindOf(unstyledReason)).toBe(kind);
    }
    expect(draftReasonOf("screen", { hasScreenStyles: false })).toBe(SCREEN_HOLDS_TEXT);
    expect(draftReasonOf("screen", { hasScreenStyles: true })).toBe(SCREEN_HOLDS_TEXT);
  });

  test("a failure that may have typed something has no kind", () => {
    for (const reason of ["modal-held", "submit threw", "paste marker in text", undefined]) {
      expect(failureKindOf(reason)).toBeNull();
    }
  });
});
