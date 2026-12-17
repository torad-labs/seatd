import { expect, test } from "bun:test";
import { createManualClock, type ManualClock } from "#kernel/manual-clock.memory.ts";
import { type EndingRoot, finishDaemon } from "./daemon-finish.ts";
import { deferStep, unfinishedSteps } from "./disposal-steps.ts";

const DEADLINE_MS = 15_000;
const EXIT_OK = 0;
const EXIT_CRASHED = 1;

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

/** One turn of the event loop, which is all a settled promise needs to run what follows it. */
function oneTurn(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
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

/** Finishes a run that gave `runCode` over a disposal whose server step never finishes, and answers what it did. */
async function finishOverHungStep(runCode: number): Promise<{
  /** What the finish had done before the deadline passed: nothing. */
  readonly before: { readonly answer: number | undefined; readonly said: readonly string[] };
  readonly answer: number | undefined;
  readonly failure: unknown;
  readonly said: readonly string[];
  readonly reached: readonly string[];
}> {
  const clock = createManualClock();
  const stack = new AsyncDisposableStack();
  const reached: string[] = [];
  deferStep(stack, "the database", () => reached.push("the database"));
  deferStep(stack, "the server", neverFinishes);
  deferStep(stack, "the seat reader", () => reached.push("the seat reader"));
  const said: string[] = [];
  let answer: number | undefined;
  let failure: unknown;
  void finishDaemon(rootOver(stack, clock), runCode, (line) => said.push(line)).then(
    (code) => {
      answer = code;
    },
    (error: unknown) => {
      failure = error;
    },
  );
  await oneTurn();
  const before = { answer, said: [...said] };
  clock.advance(DEADLINE_MS);
  await oneTurn();
  return { before, answer, failure, said, reached };
}

// A finish that waited on the disposal alone would have no answer here, which is the daemon that does not exit.
test("a step that never finishes ends a requested stop at the deadline with exit 0 and one line naming where it stood", async () => {
  const { before, answer, failure, said, reached } = await finishOverHungStep(EXIT_OK);
  expect(before).toEqual({ answer: undefined, said: [] });
  expect(answer).toBe(EXIT_OK);
  expect(failure).toBeUndefined();
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("in step: the server; not reached: the database");
  expect(reached).toEqual(["the seat reader"]);
});

test("a step that never finishes after a run that failed leaves that failure's code", async () => {
  const { answer, said } = await finishOverHungStep(EXIT_CRASHED);
  expect(answer).toBe(EXIT_CRASHED);
  expect(said).toHaveLength(1);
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
