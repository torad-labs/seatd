import { describe, expect, test } from "bun:test";
import type { Look } from "./look.policy.ts";
import { meterPieces } from "./meter.policy.ts";
import { plainText } from "./paint.policy.ts";
import { type TreeNode, treeLines } from "./tree.policy.ts";

const UNICODE: Look = { isColor: false, isAscii: false, width: undefined, isLive: false };
const ASCII: Look = { isColor: false, isAscii: true, width: undefined, isLive: false };
const USE = { half: 50, over: 150, cap: 100, soft: 75 } as const;
/** The track's cells, and where its fill, its soft mark and its rest fall for half of a cap with 75 marked. */
const CELLS = { track: 20, half: 10, beforeMark: 5, afterMark: 4 } as const;

function bar(input: { used: number; soft?: number; hard?: number; look?: Look }): string {
  return plainText(meterPieces({ look: UNICODE, ...input }));
}

describe("a meter", () => {
  test("fills its track as far as the use reaches against the hard cap, and ends in the hard cap's mark", () => {
    expect(bar({ used: USE.half, hard: USE.cap })).toBe(
      `${"█".repeat(CELLS.half)}${"░".repeat(CELLS.half)}┃`,
    );
  });

  test("marks a soft cap below the hard one where it falls in the track", () => {
    expect(bar({ used: USE.half, soft: USE.soft, hard: USE.cap })).toBe(
      `${"█".repeat(CELLS.half)}${"░".repeat(CELLS.beforeMark)}╎${"░".repeat(CELLS.afterMark)}┃`,
    );
  });

  test("stands for the soft cap where only that is set, and a use past the cap fills it and no further", () => {
    expect(bar({ used: USE.over, soft: USE.cap })).toBe(`${"█".repeat(CELLS.track)}╎`);
  });

  test("is nothing at all where no cap is set, and ASCII where the look asks", () => {
    expect(meterPieces({ used: USE.half, look: UNICODE })).toEqual([]);
    expect(bar({ used: USE.half, hard: USE.cap, look: ASCII })).toBe(
      `${"#".repeat(CELLS.half)}${".".repeat(CELLS.half)}|`,
    );
  });
});

describe("a tree", () => {
  test("draws each node under its parent behind a branch, with a rail beside the nodes still to come", () => {
    const leaf = (name: string): TreeNode => ({ line: [name], children: [] });
    const lines = treeLines(
      { line: ["root"], children: [{ line: ["a"], children: [leaf("a1"), leaf("a2")] }, leaf("b")] },
      { look: UNICODE, indent: "  " },
    ).map(plainText);
    expect(lines).toEqual(["  root", "  ├─ a", "  │  ├─ a1", "  │  └─ a2", "  └─ b"]);
  });
});
