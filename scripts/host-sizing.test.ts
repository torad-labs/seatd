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
/** The workers and the static steps a small machine ran before any of this, and still runs. */
const WORKERS_WHEN_SMALL = 4;
const STEPS_WHEN_SMALL = 2;
/** The static steps there are to run, which no count may exceed. */
const STATIC_STEPS = 7;
/** A machine with cores to spare, and one without. */
const A_BUILD_BOX = 16;
const A_SMALL_MACHINE = 4;
/** A count a run asks for, and one larger than any machine would give it. */
const ASKED = 3;
const ASKED_PAST_THE_CAP = 32;

/** Whether `counts` never falls as the machine grows. */
const risesWithTheMachine = (counts: readonly number[]): boolean =>
  counts.every((count, at) => at === 0 || count >= (counts[at - 1] ?? 0));

test("a bigger machine never runs fewer workers, and a build box runs twice what a small machine does", () => {
  expect(risesWithTheMachine(HOSTS.map((cpus) => workerCountOf({ asked: undefined, cpus })))).toBe(true);
  expect(workerCountOf({ asked: undefined, cpus: A_BUILD_BOX })).toBe(
    2 * workerCountOf({ asked: undefined, cpus: A_SMALL_MACHINE }),
  );
});

test("a small or capped machine keeps the workers it ran before, and no machine runs fewer", () => {
  const small = HOSTS.filter((cpus) => cpus <= WORKERS_WHEN_SMALL * 2);
  expect(small.map((cpus) => workerCountOf({ asked: undefined, cpus }))).toEqual(
    small.map(() => WORKERS_WHEN_SMALL),
  );
  const under = HOSTS.filter((cpus) => workerCountOf({ asked: undefined, cpus }) < WORKERS_WHEN_SMALL);
  expect(under).toEqual([]);
});

test("a machine is never taken whole: the workers leave cores for what else runs on it", () => {
  for (const cpus of HOSTS) {
    const workers = workerCountOf({ asked: undefined, cpus });
    expect(workers === WORKERS_WHEN_SMALL || workers < cpus).toBe(true);
  }
});

test("the asked-for count is the one the suite runs on, whatever the machine", () => {
  expect(workerCountOf({ asked: String(ASKED), cpus: MOST_CPUS })).toBe(ASKED);
  expect(workerCountOf({ asked: String(ASKED_PAST_THE_CAP), cpus: STEPS_WHEN_SMALL })).toBe(
    ASKED_PAST_THE_CAP,
  );
});

test("a count that is not a positive whole number leaves the machine to answer", () => {
  const machine = workerCountOf({ asked: undefined, cpus: A_BUILD_BOX });
  for (const nonsense of ["0", "-2", "many", "2.5", "", undefined]) {
    expect(workerCountOf({ asked: nonsense, cpus: A_BUILD_BOX })).toBe(machine);
  }
});

test("the static steps move with the CPUs too, and a small machine keeps the two it ran before", () => {
  expect(risesWithTheMachine(HOSTS.map(staticStepsAtOnceOn))).toBe(true);
  expect(staticStepsAtOnceOn(A_SMALL_MACHINE)).toBe(STEPS_WHEN_SMALL);
  expect(staticStepsAtOnceOn(A_BUILD_BOX)).toBeGreaterThan(staticStepsAtOnceOn(A_SMALL_MACHINE));
});

test("no machine runs more static steps than there are, or fewer than it ran before", () => {
  for (const cpus of HOSTS) {
    expect(staticStepsAtOnceOn(cpus)).toBeLessThanOrEqual(STATIC_STEPS);
    expect(staticStepsAtOnceOn(cpus)).toBeGreaterThanOrEqual(STEPS_WHEN_SMALL);
  }
});
