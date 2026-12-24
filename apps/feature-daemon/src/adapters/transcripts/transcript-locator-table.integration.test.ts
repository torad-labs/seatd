import { describe, expect, test } from "bun:test";
import { TABLE_R_BEGUN_MS, type TableAnswer, type TableRow } from "./_transcript-table-rows.ts";
import { locateTableRow, type TableNeighbourRun } from "./_transcript-table-world.ts";

// R starts inside both windows in the launcher's second root. The earlier rollout
// is in their first root, inside only the neighbour's window.
const SHARED: TableRow = {
  isDeclaredAsLaunched: true,
  isNeighbourPlaced: true,
  pin: "nobody",
  roots: "identical",
  hasEarlierRollout: true,
};
const REDECLARED: TableRow = { ...SHARED, isDeclaredAsLaunched: false, hasEarlierRollout: false };
const DISJOINT: TableRow = { ...SHARED, roots: "disjoint" };
const UNPLACED: TableRow = { ...DISJOINT, isNeighbourPlaced: false };

function ownership(row: TableRow, run: TableNeighbourRun = { isRunning: true }): TableAnswer {
  const { located, answers } = locateTableRow(row, run);
  if (located === undefined) {
    return "none";
  }
  if (located === answers["rollout R"]) {
    return "rollout R";
  }
  if (located === answers["its pinned rollout"]) {
    return "its pinned rollout";
  }
  throw new Error(`unexpected rollout for ${JSON.stringify(row)}: ${located}`);
}

describe("ownership of day-folder rollout R", () => {
  test("a shared launch root makes R ambiguous even when another file better fits the neighbour", () => {
    expect(ownership(SHARED)).toBe("none");
    for (const roots of ["partly overlapping", "aliased by *", "aliased by a symlink"] as const) {
      expect(ownership({ ...REDECLARED, roots }), roots).toBe("none");
    }
  });

  test("disjoint roots exclude a placed neighbour, but its declaration cannot place it", () => {
    expect(ownership(DISJOINT)).toBe("rollout R");
    expect(ownership(UNPLACED)).toBe("none");
  });

  test("a narrower declaration cannot hide R or admit the earlier file outside the seat's window", () => {
    expect(ownership({ ...DISJOINT, isDeclaredAsLaunched: false })).toBe("rollout R");
    expect(ownership({ ...REDECLARED, roots: "disjoint" })).toBe("rollout R");
  });
});

describe("session pins and lifetime of a competing writer", () => {
  test("only a launch bound to another rollout on disk rules the neighbour out", () => {
    expect(ownership({ ...SHARED, pin: "the neighbour's seat alone" })).toBe("none");
    expect(ownership({ ...SHARED, pin: "the neighbour's launch" })).toBe("rollout R");
    // Under aliased roots the pinned rollout is on disk twice, equally old: the tie does not hide the pin.
    for (const roots of ["partly overlapping", "aliased by *", "aliased by a symlink"] as const) {
      expect(ownership({ ...REDECLARED, roots, pin: "the neighbour's launch" }), roots).toBe("rollout R");
    }
    // Without a placement the pin has to be visible in the seat's own roots.
    expect(ownership({ ...UNPLACED, roots: "identical", pin: "the neighbour's seat alone" })).toBe("none");
    expect(ownership({ ...UNPLACED, pin: "the neighbour's launch" })).toBe("none");
    expect(ownership({ ...UNPLACED, roots: "aliased by a symlink", pin: "the neighbour's launch" })).toBe(
      "rollout R",
    );
  });

  test("a pin wins outside the window even if another declaration names it without resuming it", () => {
    for (const isNeighbourPlaced of [true, false]) {
      expect(
        ownership({ ...SHARED, pin: "the seat", isNeighbourPlaced }),
        `neighbour placed: ${isNeighbourPlaced}`,
      ).toBe("its pinned rollout");
    }
    expect(ownership({ ...REDECLARED, pin: "both seats, the neighbour launched fresh" })).toBe(
      "its pinned rollout",
    );
  });

  test("a neighbour resuming the same id blocks the pin unless placed in disjoint roots", () => {
    const pin = "both, the neighbour by its launch";
    for (const roots of [
      "identical",
      "partly overlapping",
      "aliased by *",
      "aliased by a symlink",
    ] as const) {
      expect(ownership({ ...REDECLARED, pin, roots }), roots).toBe("none");
    }
    expect(ownership({ ...UNPLACED, pin })).toBe("none");
    expect(ownership({ ...DISJOINT, pin })).toBe("its pinned rollout");
  });

  test("only an observed exit strictly before R rules out a possible writer", () => {
    for (const row of [SHARED, { ...SHARED, isNeighbourPlaced: false }]) {
      expect(
        ownership(row, { isRunning: false, exitedAtMs: TABLE_R_BEGUN_MS - 1 }),
        JSON.stringify(row),
      ).toBe("rollout R");
      expect(ownership(row, { isRunning: false, exitedAtMs: TABLE_R_BEGUN_MS }), JSON.stringify(row)).toBe(
        "none",
      );
      expect(ownership(row, { isRunning: false }), JSON.stringify(row)).toBe("none");
    }
  });
});
