import { expect, test } from "bun:test";
import { builtInProfileOf } from "#features/harnesses/configured-profile.policy.ts";
import { readInputLine } from "#features/submit/input-line.policy.ts";

test("only a wholly dim suggestion is empty, including wrapped and wide text", () => {
  const box = builtInProfileOf("claude").inputBox;
  for (const [first, second] of [
    ["again", "again"],
    ["write this next", "run tests"],
    ["界🙂", "Try a new idea"],
    ["αβγ", "界🙂"],
  ] as const) {
    const rows = ["────────", `❯ ${first}`, `  ${second}`, "────────"];
    for (const typedRow of [-1, 1, 2]) {
      const cells = rows.map((row, rowIndex) =>
        Array.from(row, (chars) => ({ chars, style: { isDim: rowIndex !== typedRow, isInverse: false } })),
      );
      const input = readInputLine(rows.join("\n"), { box, readCells: () => cells });
      let expected = `${first}\n${second}`;
      if (typedRow === -1) {
        expected = "";
      }
      expect(input, `${first} / ${second}, normal row ${typedRow}`).toBe(expected);
    }
    expect(readInputLine(rows.join("\n"), { box, readCells: () => [] })).toBe(`${first}\n${second}`);
  }
});
