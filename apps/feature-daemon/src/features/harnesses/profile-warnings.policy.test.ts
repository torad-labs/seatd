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
  for (const [name, extra, warning] of rows) {
    test(`${name}`, () => {
      expect(profileWarnings(profileWithRule(extra))).toContain(warning);
    });
  }

  test("a rule that uses only the keys the schema knows warns of nothing", () => {
    expect(
      profileWarnings(
        profileWithRule({
          rejectBefore: PATTERN,
          restContext: PATTERN,
          requiresEmpty: true,
          selection: { pattern: PATTERN, selectedCapture: "s", ordinalCapture: "o", first: 1 },
          numbers: [{ capture: "n", min: 1, maxCapture: "m" }],
        }),
      ),
    ).toEqual([]);
  });
});
