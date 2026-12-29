import { describe, expect, test } from "bun:test";
import { profileWarnings } from "./profile-warnings.policy.ts";

const PATTERN = { source: "^ok$" };

/** A profile whose one screen rule carries `extra`, beside the fields every rule needs. */
function profileWithRule(extra: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return {
    provider: "quill",
    screenState: {
      placeholder: PATTERN,
      rules: [{ state: "working", pattern: PATTERN, ...extra }],
    },
  };
}

describe("a key a screen rule does not know warns where it is written", () => {
  const rows: readonly (readonly [string, Readonly<Record<string, unknown>>, string])[] = [
    [
      "the pattern a rule rejects before",
      { rejectBefore: { ...PATTERN, flag: "u" } },
      "screenState.rules[].rejectBefore has an unknown key 'flag'; ignored",
    ],
    [
      "the selection a rule reads",
      { selection: { pattern: PATTERN, first: 1, extra: true } },
      "screenState.selection has an unknown key 'extra'; ignored",
    ],
    [
      "the pattern of that selection",
      { selection: { pattern: { ...PATTERN, flag: "u" } } },
      "screenState.selection.pattern has an unknown key 'flag'; ignored",
    ],
    [
      "a number range of a rule",
      { numbers: [{ capture: "n", min: 1, extra: true }] },
      "screenState.numbers[] has an unknown key 'extra'; ignored",
    ],
  ];
  test("each nested screen-rule warning names its precise path, and a rule of known keys warns of nothing", () => {
    for (const [name, extra, warning] of rows) {
      expect(profileWarnings(profileWithRule(extra)), name).toContain(warning);
    }
    const known = {
      rejectBefore: PATTERN,
      restContext: PATTERN,
      requiresEmpty: true,
      selection: { pattern: PATTERN, selectedCapture: "s", ordinalCapture: "o", first: 1 },
      numbers: [{ capture: "n", min: 1, maxCapture: "m" }],
    };
    expect(profileWarnings(profileWithRule(known))).toEqual([]);
  });
});

test("a key a terminal turn's record does not know warns where it is written", () => {
  const match = { type: "end" };
  expect(
    profileWarnings({
      provider: "quill",
      terminalTurn: {
        ended: [
          { match, interrupted: true },
          { match, interupted: true },
        ],
        opened: [{ match }, { match, interrupted: true }],
      },
    }),
  ).toEqual([
    "terminalTurn.ended[] has an unknown key 'interupted'; ignored",
    "terminalTurn.opened[] has an unknown key 'interrupted'; ignored",
  ]);
});
