import { describe, expect, test } from "bun:test";
import {
  collapseWhitespace,
  MIN_MATCH_LENGTH,
  MODAL_HOLD_WINDOW_MS,
  messageBody,
  normalizedHash,
  normalizeText,
  stampMessage,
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
