import { afterEach, expect, test } from "bun:test";
import { SEATD_VARIABLE } from "../packages/protocol/src/seatd-variables.ts";
import { testCommand } from "./test-command.ts";

/*
 * How many workers the suite runs on. The count is the machine's answer rather than a constant, so a machine with
 * cores to spare finishes the check in half the time; a run that has to be reproduced, or a leg that shares a CI
 * runner with nothing else, pins it instead.
 */

const VARIABLE: string = SEATD_VARIABLE.testWorkers.current;
/** The fewest the suite ever runs on, and the most: scripts/test-command.ts says why each. */
const LEAST = 4;
const MOST = 8;
/** A count asked for that the machine has no say over. */
const ASKED = 3;

const asked: string | undefined = Bun.env[VARIABLE];

afterEach(() => {
  if (asked === undefined) {
    delete Bun.env[VARIABLE];
    return;
  }
  Bun.env[VARIABLE] = asked;
});

/** The `--parallel=n` the command carries. */
function workers(command: readonly string[]): number {
  const flag = command.find((argument) => argument.startsWith("--parallel="));
  return Number(flag?.slice("--parallel=".length));
}

test("the asked-for worker count is the one the suite runs on", () => {
  Bun.env[VARIABLE] = String(ASKED);
  expect(workers(testCommand("report.xml"))).toBe(ASKED);
});

test("a worker count that is not a positive whole number leaves the machine to answer", () => {
  for (const nonsense of ["0", "-2", "many", "2.5", ""]) {
    Bun.env[VARIABLE] = nonsense;
    const count = workers(testCommand("report.xml"));
    expect(count).toBeGreaterThanOrEqual(LEAST);
    expect(count).toBeLessThanOrEqual(MOST);
  }
});

test("the machine's own answer stays between the fewest workers and the most", () => {
  delete Bun.env[VARIABLE];
  const count = workers(testCommand("report.xml"));
  expect(Number.isInteger(count)).toBe(true);
  expect(count).toBeGreaterThanOrEqual(LEAST);
  expect(count).toBeLessThanOrEqual(MOST);
});
