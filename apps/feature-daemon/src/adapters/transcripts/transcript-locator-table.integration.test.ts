import { describe, expect, test } from "bun:test";
import { SECOND_MS } from "./_transcript-moments.ts";
import {
  TABLE_R_BEGUN_MS,
  type TableAnswer,
  type TableRow,
  tableAnswerOf,
  tableRows,
  tableTitleOf,
} from "./_transcript-table-rows.ts";
import { locateTableRow, type TableNeighbourRun } from "./_transcript-table-world.ts";

describe("who a day-folder rollout belongs to, for every combination of what the ownership rule reads", () => {
  for (const row of tableRows()) {
    const answer = tableAnswerOf(row);
    test(`${tableTitleOf(row)}: ${answer}`, () => {
      const outcome = locateTableRow(row, { isRunning: true });
      expect(outcome.located).toBe(outcome.answers[answer]);
    });
  }
});

interface ExitCase {
  readonly title: string;
  readonly run: TableNeighbourRun;
  readonly answer: TableAnswer;
}

const EXITS: readonly ExitCase[] = [
  {
    title: "its exit seen before R was begun",
    run: { isRunning: false, exitedAtMs: TABLE_R_BEGUN_MS - SECOND_MS },
    answer: "rollout R",
  },
  {
    title: "its exit seen as R was begun",
    run: { isRunning: false, exitedAtMs: TABLE_R_BEGUN_MS },
    answer: "none",
  },
  { title: "its exit never seen", run: { isRunning: false }, answer: "none" },
];

function placedOf(isNeighbourPlaced: boolean): "a placed" | "an unplaced" {
  if (isNeighbourPlaced) {
    return "a placed";
  }
  return "an unplaced";
}

describe("an exited neighbour could have written only rollouts begun by the time its exit was seen", () => {
  for (const isNeighbourPlaced of [true, false]) {
    for (const exit of EXITS) {
      const row: TableRow = {
        isDeclaredAsLaunched: true,
        isNeighbourPlaced,
        pin: "nobody",
        roots: "identical",
        hasEarlierRollout: true,
      };
      test(`${placedOf(isNeighbourPlaced)} neighbour, ${exit.title}: ${exit.answer}`, () => {
        const outcome = locateTableRow(row, exit.run);
        expect(outcome.located).toBe(outcome.answers[exit.answer]);
      });
    }
  }
});
