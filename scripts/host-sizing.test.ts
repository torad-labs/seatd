import { expect, test } from "bun:test";
import { staticStepsAtOnceOn, workerCountOf } from "./host-sizing.ts";

/*
 * How much of the machine the check takes. The point of reading the host is that a bigger machine finishes sooner
 * and a capped one stands aside, so what these protect is that the counts move with the CPUs at all: a constant
 * would satisfy any test that only asserts a range. Bun reports a CPU quota as the CPU count, so a capped run and a
 * small machine are one case here.
 */

/** The largest machine these look at; every count from one to it is checked. */
const MOST_CPUS = 64;
/** Every CPU count a run could meet, from a run capped to one core up. */
const HOSTS: readonly number[] = Array.from({ length: MOST_CPUS }, (_, at) => at + 1);
const SMALL_WORKERS = 4;
const SMALL_STEPS = 2;
const BUILD_BOX = 16;
const MAX_WORKERS = 8;
const MAX_STEPS = 6;
/** A count a run asks for, and one larger than any machine would give it. */
const ASKED = 3;
const ASKED_PAST_THE_CAP = 32;

/** Whether `counts` never falls as the machine grows. */
const risesWithTheMachine = (counts: readonly number[]): boolean =>
  counts.every((count, at) => at === 0 || count >= (counts[at - 1] ?? 0));

test("worker count scales to the machine unless a valid explicit value overrides it", () => {
  const counts = HOSTS.map((cpus) => workerCountOf({ asked: undefined, cpus }));
  expect(risesWithTheMachine(counts)).toBe(true);
  expect(counts.slice(0, MAX_WORKERS)).toEqual(Array.from({ length: MAX_WORKERS }, () => SMALL_WORKERS));
  expect(counts[BUILD_BOX - 1]).toBe(MAX_WORKERS);
  expect(counts.at(-1)).toBe(MAX_WORKERS);
  expect(counts.every((workers, index) => workers === SMALL_WORKERS || workers < index + 1)).toBe(true);
  expect(workerCountOf({ asked: String(ASKED), cpus: MOST_CPUS })).toBe(ASKED);
  expect(workerCountOf({ asked: String(ASKED_PAST_THE_CAP), cpus: SMALL_STEPS })).toBe(ASKED_PAST_THE_CAP);
  for (const asked of ["0", "-2", "many", "2.5", "", undefined]) {
    expect(workerCountOf({ asked, cpus: BUILD_BOX }), String(asked)).toBe(MAX_WORKERS);
  }
});

test("static concurrency grows from two to six without falling as CPUs increase", () => {
  const counts = HOSTS.map(staticStepsAtOnceOn);
  expect(risesWithTheMachine(counts)).toBe(true);
  expect(counts[0]).toBe(SMALL_STEPS);
  expect(staticStepsAtOnceOn(SMALL_WORKERS)).toBe(SMALL_STEPS);
  expect(staticStepsAtOnceOn(BUILD_BOX)).toBe(MAX_STEPS);
  expect(counts.at(-1)).toBe(MAX_STEPS);
});
