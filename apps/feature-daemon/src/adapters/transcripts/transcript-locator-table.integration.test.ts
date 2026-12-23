import { describe, expect, test } from "bun:test";
import { TABLE_R_BEGUN_MS, type TableAnswer, type TableRow } from "./_transcript-table-rows.ts";
import { locateTableRow, type TableNeighbourRun } from "./_transcript-table-world.ts";

// R is in the launch-only folder. An earlier rollout in the shared folder is
// inside the neighbour's window but outside ours. Neither is the old pinned file.
const shared: TableRow = {
  isDeclaredAsLaunched: true,
  isNeighbourPlaced: true,
  pin: "nobody",
  roots: "identical",
  hasEarlierRollout: false,
};

const resumed = "both, the neighbour by its launch";
const launch = "the neighbour's launch";
// A fresh launch must find the candidate through a folder alias; two resumes instead compare roots.
const cases: readonly (readonly [string, Partial<TableRow>, TableAnswer, TableNeighbourRun?])[] = [
  [
    "a fresh writer still contends through a symlink after redeclaration",
    { roots: "aliased by a symlink", isDeclaredAsLaunched: false },
    "none",
  ],
  ["an earlier file is not proof the neighbour owns only that file", { hasEarlierRollout: true }, "none"],
  [
    "our launch still sees R after redeclaration",
    { roots: "disjoint", isDeclaredAsLaunched: false, hasEarlierRollout: true },
    "rollout R",
  ],
  [
    "redeclaration cannot hide a competing launch",
    { roots: "partly overlapping", isDeclaredAsLaunched: false },
    "none",
  ],
  [
    "an unknown launch may overlap despite a disjoint declaration",
    { roots: "disjoint", isNeighbourPlaced: false },
    "none",
  ],
  ["a neighbour's declaration does not bind its process", { pin: "the neighbour's seat alone" }, "none"],
  [
    "a neighbour resumed elsewhere in our roots",
    { pin: launch, roots: "partly overlapping", isDeclaredAsLaunched: false },
    "rollout R",
  ],
  [
    "a visible resume settles even an unplaced neighbour",
    { pin: launch, isNeighbourPlaced: false },
    "rollout R",
  ],
  [
    "an unplaced neighbour's missing resume cannot clear R",
    { pin: launch, isNeighbourPlaced: false, roots: "disjoint" },
    "none",
  ],
  [
    "an unplaced start alone cannot dislodge an explicit pin",
    { pin: "the seat", isNeighbourPlaced: false },
    "its pinned rollout",
  ],
  [
    "our pin beats an overlapping fresh launch even under the same declaration",
    { pin: "both seats, the neighbour launched fresh", hasEarlierRollout: true },
    "its pinned rollout",
  ],
  [
    "resumes in overlapping launch roots conflict despite redeclaration",
    { pin: resumed, roots: "partly overlapping", isDeclaredAsLaunched: false },
    "none",
  ],
  ["resumes conflict through a glob", { pin: resumed, roots: "aliased by *" }, "none"],
  ["resumes conflict through a symlink", { pin: resumed, roots: "aliased by a symlink" }, "none"],
  ["the same id in disjoint roots is independent", { pin: resumed, roots: "disjoint" }, "its pinned rollout"],
  [
    "an unplaced resume of our id is unsafe",
    { pin: resumed, roots: "disjoint", isNeighbourPlaced: false },
    "none",
  ],
  [
    "even an unplaced neighbour cannot have begun R a millisecond after its exit",
    { isNeighbourPlaced: false, hasEarlierRollout: true },
    "rollout R",
    { isRunning: false, exitedAtMs: TABLE_R_BEGUN_MS - 1 },
  ],
  [
    "a neighbour can have begun R at the instant of its exit",
    { hasEarlierRollout: true },
    "none",
    { isRunning: false, exitedAtMs: TABLE_R_BEGUN_MS },
  ],
  [
    "an unplaced neighbour with no observed exit time still contends",
    { isNeighbourPlaced: false, hasEarlierRollout: true },
    "none",
    { isRunning: false },
  ],
];

describe("day-folder transcript ownership", () => {
  for (const [scenario, changes, answer, run] of cases) {
    test(`${scenario}: ${answer}`, () => {
      const outcome = locateTableRow({ ...shared, ...changes }, run ?? { isRunning: true });
      expect(outcome.located).toBe(outcome.answers[answer]);
    });
  }
});
