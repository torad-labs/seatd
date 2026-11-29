import { expect, test } from "bun:test";
import { builtInProfileOf } from "#features/harnesses/configured-profile.policy.ts";
import { readInputLine } from "#features/submit/input-line.policy.ts";

test("across generated suggestion text and styling, only wholly dim input is empty", () => {
  const box = builtInProfileOf("claude").inputBox;
  const words = ["again", "界🙂", "write this next", "run tests", "Try a new idea", "αβγ"];
  for (const first of words) {
    for (const second of words) {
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
        expect(input).toBe(expected);
      }
      expect(readInputLine(rows.join("\n"), { box, readCells: () => [] })).toBe(`${first}\n${second}`);
    }
  }
});
