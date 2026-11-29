import { describe, expect, test } from "bun:test";
import { FLEET_PANE_DIALOGS, isDialogShowing } from "./pane-dialog.policy.ts";

/** The patterns of a dialog a profile of its own declares: a prompt, and the answers it takes. */
const TOOL_PROMPT = /Allow this tool\?/u;
const YES_NO_ANSWER = /\[y\/n\]/u;

/** A frame from its rows, as the screen service renders one. */
const frameOf = (...rows: readonly string[]): string => rows.join("\n");

describe("the Fleet gate holds a paste while a dialog Enter would answer shows", () => {
  const rows: readonly { readonly name: string; readonly frame: string; readonly isHeld: boolean }[] = [
    {
      name: "a selector, a caret on a numbered option beside the list",
      frame: frameOf("Pick a model", "❯ 1. Opus", "  2. Sonnet"),
      isHeld: true,
    },
    {
      name: "a caret on a numbered row with no option list beside it is no selector",
      frame: frameOf("❯ 1. ship it"),
      isHeld: false,
    },
    { name: "a numbered list with no caret is text", frame: frameOf("1. first", "2. second"), isHeld: false },
    {
      name: "the folder trust dialog",
      frame: frameOf("Do you trust the files in this folder?", "Enter to confirm"),
      isHeld: true,
    },
    { name: "the plan dialog", frame: frameOf("Ready to code?", "❯ 1. Yes, proceed"), isHeld: true },
    { name: "a frame with nothing on it", frame: "", isHeld: false },
    {
      name: "a dialog above the last 8 lines of content has been answered",
      frame: frameOf(
        "Do you want to trust this folder?",
        ...Array.from({ length: 8 }, (_, row) => `line ${row}`),
      ),
      isHeld: false,
    },
    {
      name: "the blank rows a tall grid leaves under the content do not push a dialog out",
      frame: frameOf("Do you want to trust this folder?", "line", ...Array.from({ length: 20 }, () => "   ")),
      isHeld: true,
    },
  ];
  for (const row of rows) {
    test(`${row.name}`, () => {
      expect(isDialogShowing(row.frame, FLEET_PANE_DIALOGS)).toBe(row.isHeld);
    });
  }
});

describe("a profile's own dialogs", () => {
  test("a profile with none never holds a paste", () => {
    expect(isDialogShowing(frameOf("Do you trust the files in this folder?"), [])).toBe(false);
  });

  test("a dialog shows only when every one of its patterns matches", () => {
    const dialogs = [[TOOL_PROMPT, YES_NO_ANSWER]];
    expect(isDialogShowing(frameOf("Allow this tool?", "[y/n]"), dialogs)).toBe(true);
    expect(isDialogShowing(frameOf("Allow this tool?"), dialogs)).toBe(false);
  });
});
