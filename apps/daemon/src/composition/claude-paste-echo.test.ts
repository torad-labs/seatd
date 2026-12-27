import { expect, test } from "bun:test";
import { harnessCatalogFrom } from "./harness-profile-config.ts";

/*
 * The paste markers Claude Code draws in its input box for a paste it folds away, read against the shipped Claude
 * profile, since the closed-loop submit presses Enter only once it sees the paste echoed (29-native-messaging.md).
 * Claude Code 2.1.328 draws `[Pasted text #N]` for a long paste on one line and `[Pasted text #N +M lines]` for one
 * with several lines (seen in a seat on November 19, 2026). The profile took only the first, so a verbatim message
 * with newlines was pasted and never submitted, and stayed in the box.
 */

function claudeEchoPattern(): RegExp {
  const catalog = harnessCatalogFrom(undefined);
  if (!catalog.ok) {
    throw new Error(catalog.error);
  }
  const pattern = catalog.value.profileOf("claude")?.inputBox?.echoPattern;
  if (pattern === undefined) {
    throw new Error("the shipped Claude profile names no echo pattern");
  }
  return pattern;
}

test("the shipped profile recognizes only whole folded text markers with a complete optional line count", () => {
  const pattern = claudeEchoPattern();
  for (const [words, isEcho] of [
    ["[Pasted text #1]", true],
    ["[Pasted text #1] and more", false],
    ["[Pasted image #1]", false],
    ["[Pasted text #4 +3 lines]", true],
    ["[Pasted text #4 +3]", false],
    ["Pasted text #4 +3 lines", false],
    ["[Pasted text #2 +1 line]", true],
  ] as const) {
    pattern.lastIndex = 0;
    expect(pattern.test(words), words).toBe(isEcho);
  }
});
