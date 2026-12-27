import { describe, expect, test } from "bun:test";
import { FLEET_PANE_DIALOGS, isDialogShowing } from "./pane-dialog.policy.ts";

/** The patterns of a dialog a profile of its own declares: a prompt, and the answers it takes. */
const TOOL_PROMPT = /Allow this tool\?/u;
const YES_NO_ANSWER = /\[y\/n\]/u;

/** A frame from its rows, as the screen service renders one. */
const frameOf = (...rows: readonly string[]): string => rows.join("\n");

describe("the Fleet gate holds a paste while a dialog Enter would answer shows", () => {
  test("the explicit plan answer blocks a paste alone; an ordinary selector also needs a list", () => {
    const selected = "❯ 1. Opus";
    const next = "  2. Sonnet";
    expect(isDialogShowing(selected, FLEET_PANE_DIALOGS)).toBe(false);
    const answer = "❯ 1. Yes, proceed";
    expect(isDialogShowing(answer, FLEET_PANE_DIALOGS)).toBe(true);
    expect(isDialogShowing(frameOf("Ready to code?", answer), FLEET_PANE_DIALOGS)).toBe(true);
    expect(isDialogShowing(frameOf("1. Opus", next), FLEET_PANE_DIALOGS)).toBe(false);
    expect(isDialogShowing(frameOf(selected, next), FLEET_PANE_DIALOGS)).toBe(true);
  });

  test("trust prompts expire after eight content lines, ignoring trailing blank rows", () => {
    const prompt = "Do you want to trust this folder?";
    const lines = Array.from({ length: 8 }, (_, row) => `line ${row}`);
    const padding = Array.from({ length: 20 }, () => "   ");
    expect(isDialogShowing(frameOf(prompt, ...lines.slice(1), ...padding), FLEET_PANE_DIALOGS)).toBe(true);
    expect(isDialogShowing(frameOf(prompt, ...lines, ...padding), FLEET_PANE_DIALOGS)).toBe(false);
  });
});

describe("a profile's own dialogs", () => {
  test("the profile must define a nonempty set of matching patterns to hold a paste", () => {
    const dialogs = [[TOOL_PROMPT, YES_NO_ANSWER]];
    const frame = frameOf("Allow this tool?", "[y/n]");
    expect(isDialogShowing(frame, [])).toBe(false);
    expect(isDialogShowing(frame, [[]])).toBe(false);
    expect(isDialogShowing(frame, dialogs)).toBe(true);
    expect(isDialogShowing("Allow this tool?", dialogs)).toBe(false);
  });
});
