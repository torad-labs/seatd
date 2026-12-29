import { describe, expect, test } from "bun:test";
import { visibleBoxRows } from "#kernel/visible-box-rows.ts";
import { builtInProfileOf, parseConfiguredProfiles } from "./configured-profile.policy.ts";
import { isDialogShowing } from "./pane-dialog.policy.ts";

const NOT_A_CHARACTER = 3;
/** Claude Code 2.1.323 at 24 rows drew seven rows of box (measured November 13, 2026). */
const SCREEN_ROWS = 24;
const MEASURED_ROWS = 7;
const TALL_SCREEN_ROWS = 50;
const TALL_VISIBLE_ROWS = 20;
const SHORT_SCREEN_ROWS = 10;
const MIN_VISIBLE_ROWS = 3;
const FOLD = { maxChars: 800, maxNewlines: 2, reservedRows: 10, settleMs: 150 };
const REGISTRY = { roots: ["~/.quill/live"], sessionIdField: "sessionId" };
const BOX = { rule: "=", prompt: ">" };
const SCREEN_STATE = { placeholder: { source: "^Ask$" }, rules: [] };
const TYPED = "^> (?<input>.+)$";

function warningsOf(profile: Readonly<Record<string, unknown>>): readonly string[] {
  const parsed = parseConfiguredProfiles(
    JSON.stringify([{ provider: "quill", executable: "quill", ...profile }]),
  );
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  return parsed.value[0]?.warnings ?? [];
}

function refusalOf(profile: Readonly<Record<string, unknown>>): string {
  const parsed = parseConfiguredProfiles(
    JSON.stringify([{ provider: "quill", executable: "quill", ...profile }]),
  );
  if (parsed.ok) {
    throw new Error("the profile was accepted");
  }
  return parsed.error;
}

describe("a key a section does not know warns where it is written, nested or not", () => {
  test("one patch reports each unknown key by its own path, without warning about known neighbors", () => {
    const valid = {
      sessionRegistry: REGISTRY,
      inputBox: { ...BOX, pasteFold: FOLD },
      interruptKeys: "\u001b",
      screenState: { ...SCREEN_STATE, typedComposer: { source: TYPED, flags: "u" } },
    };
    expect(warningsOf(valid)).toEqual([]);
    const warnings = warningsOf({
      ...valid,
      interruptKey: "x",
      sessionRegistry: { ...REGISTRY, rots: [] },
      inputBox: { ...BOX, pasteFold: { ...FOLD, maxChar: 1 } },
      screenState: { ...SCREEN_STATE, typedComposer: { ...valid.screenState.typedComposer, flag: "u" } },
    });
    expect(new Set(warnings)).toEqual(
      new Set([
        "the profile has an unknown key 'interruptKey'; ignored",
        "sessionRegistry has an unknown key 'rots'; ignored",
        "inputBox.pasteFold has an unknown key 'maxChar'; ignored",
        "screenState.typedComposer has an unknown key 'flag'; ignored",
      ]),
    );
  });

  test("known fields with invalid values are errors at their precise path rather than unknown-key warnings", () => {
    expect(refusalOf({ screenState: { ...SCREEN_STATE, typedComposer: { source: "(" } } })).toContain(
      "screenState.typedComposer",
    );
    expect(
      refusalOf({ inputBox: { ...BOX, pasteFold: { maxChars: 800, maxNewlines: 2, reservedRows: 10 } } }),
    ).toContain("inputBox.pasteFold.settleMs");
    expect(refusalOf({ interruptKeys: "" })).toContain("interruptKeys");
    expect(refusalOf({ interruptKeys: 27 })).toContain("interruptKeys");
  });
});

describe("what Claude Code does to text on the way in is profile data", () => {
  test("the shipped Claude profile names the shell-mode prefix, the continuation suffix and the idle-return dialog", () => {
    const claude = builtInProfileOf("claude");
    expect(claude.inputBox?.modePrefixes).toEqual(["!"]);
    expect(claude.inputBox?.continuationSuffix).toBe("\\");
    const idleReturn = [
      "You've been away 2h and this conversation is 90k tokens.",
      "If this is a new task, clearing context will save usage and be faster.",
      "Send message as a new conversation",
    ].join("\n");
    expect(isDialogShowing(idleReturn, claude.heldPasteDialogs)).toBe(true);
    expect(isDialogShowing("a plain frame", claude.heldPasteDialogs)).toBe(false);
  });

  test("a profile moves them, and one that is no list of single characters is refused, naming the field", () => {
    const parsed = parseConfiguredProfiles(
      JSON.stringify([
        {
          provider: "quill",
          executable: "quill",
          inputBox: { ...BOX, modePrefixes: ["!", "$"], continuationSuffix: "^" },
        },
      ]),
    );
    if (!parsed.ok) {
      throw new Error(parsed.error);
    }
    expect(parsed.value[0]?.inputBox?.modePrefixes).toEqual(["!", "$"]);
    expect(parsed.value[0]?.inputBox?.continuationSuffix).toBe("^");
    for (const modePrefixes of ["!", ["!!"], [" "], ["!", "!"], [NOT_A_CHARACTER]]) {
      expect(refusalOf({ inputBox: { ...BOX, modePrefixes } })).toContain("inputBox.modePrefixes");
    }
    // What is pasted after a message adds no words to it.
    for (const pasteEnding of ["", "ok", " .", 1]) {
      expect(refusalOf({ inputBox: { ...BOX, pasteEnding } })).toContain("inputBox.pasteEnding");
    }
  });
});

describe("how many rows the box shows", () => {
  test("the shipped Claude profile sizes it as Claude Code's fullscreen mode does, seven rows on a 24-row screen", () => {
    const rule = builtInProfileOf("claude").inputBox?.visibleRows;
    if (rule === undefined) {
      throw new Error("the shipped Claude profile has no visibleRows");
    }
    expect(visibleBoxRows(rule, SCREEN_ROWS)).toBe(MEASURED_ROWS);
    expect(visibleBoxRows(rule, TALL_SCREEN_ROWS)).toBe(TALL_VISIBLE_ROWS);
    expect(visibleBoxRows(rule, SHORT_SCREEN_ROWS)).toBe(MIN_VISIBLE_ROWS);
  });

  test("a rule missing a number or with a divisor of zero is refused, naming the field", () => {
    expect(refusalOf({ inputBox: { ...BOX, visibleRows: { minRows: 3, screenDivisor: 2 } } })).toContain(
      "inputBox.visibleRows.reservedRows",
    );
    expect(
      refusalOf({ inputBox: { ...BOX, visibleRows: { minRows: 3, screenDivisor: 0, reservedRows: 5 } } }),
    ).toContain("inputBox.visibleRows.screenDivisor");
    expect(
      warningsOf({
        inputBox: { ...BOX, visibleRows: { minRows: 3, screenDivisor: 2, reservedRows: 5, extra: 1 } },
      }),
    ).toContain("inputBox.visibleRows has an unknown key 'extra'; ignored");
  });
});
