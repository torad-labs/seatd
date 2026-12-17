import { expect, test } from "bun:test";
import { createManualClock, type ManualClock } from "#kernel/manual-clock.memory.ts";
import { type EndingRoot, finishDaemon } from "./daemon-finish.ts";
import { deferStep, unfinishedSteps } from "./disposal-steps.ts";

const DEADLINE_MS = 15_000;
const EXIT_OK = 0;
const EXIT_FAILED = 1;
/** How long a settled answer is waited for once the deadline has passed: a manual clock settles it at once. */
const SETTLES_MS = 500;
const NOT_ENDED = "not ended";

/** A root whose disposal is `stack` and whose one force deadline is a timer of the clock, as the daemon's is. */
function rootOver(stack: AsyncDisposableStack, clock: ManualClock, hasPassed = false): EndingRoot {
  const passed = Promise.withResolvers<void>();
  let isPassed = hasPassed;
  clock.setTimer(DEADLINE_MS, () => {
    isPassed = true;
    passed.resolve();
  });
  return {
    deadline: { isPassed: (): boolean => isPassed, passed: passed.promise },
    unfinished: () => unfinishedSteps(stack),
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

function neverFinishes(): Promise<void> {
  return new Promise<void>(() => undefined);
}

test("a disposal that finishes ends with the code the run gave, and says nothing", async () => {
  const stack = new AsyncDisposableStack();
  const done: string[] = [];
  deferStep(stack, "the database", () => done.push("the database"));
  deferStep(stack, "the server", () => done.push("the server"));
  const said: string[] = [];
  const code = await finishDaemon(rootOver(stack, createManualClock()), EXIT_OK, (line) => said.push(line));
  expect(code).toBe(EXIT_OK);
  expect(done).toEqual(["the server", "the database"]);
  expect(said).toEqual([]);
});

test("a step that never finishes ends at the deadline with a failure and one line naming where it stood", async () => {
  const clock = createManualClock();
  const stack = new AsyncDisposableStack();
  const reached: string[] = [];
  deferStep(stack, "the database", () => reached.push("the database"));
  deferStep(stack, "the server", neverFinishes);
  deferStep(stack, "the seat reader", () => reached.push("the seat reader"));
  const said: string[] = [];
  const ending = finishDaemon(rootOver(stack, clock), EXIT_OK, (line) => said.push(line));
  await Bun.sleep(1);
  expect(said).toEqual([]);
  clock.advance(DEADLINE_MS);
  // Waiting on the disposal alone would never end here, which is the daemon that does not exit.
  expect(await Promise.race([ending, Bun.sleep(SETTLES_MS).then(() => NOT_ENDED)])).toBe(EXIT_FAILED);
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("in step: the server; not reached: the database");
  expect(reached).toEqual(["the seat reader"]);
});

test("a deadline that passed before the run ended leaves the disposal no time, and the run's code stands", async () => {
  const clock = createManualClock();
  const stack = new AsyncDisposableStack();
  const reached: string[] = [];
  deferStep(stack, "the database", () => reached.push("the database"));
  const said: string[] = [];
  const code = await finishDaemon(rootOver(stack, clock, true), EXIT_OK, (line) => said.push(line));
  expect(code).toBe(EXIT_OK);
  expect(reached).toEqual([]);
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("not reached: the database");
});
