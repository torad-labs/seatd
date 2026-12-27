import { expect, test } from "bun:test";
import { course, digest, Examiner, grade, measurement, probe } from "./_curriculum-evidence.ts";
import { runCourse } from "./_curriculum-run.ts";

const TIMEOUT_MS = 240_000;
const SUCCESS = {
  phase: "closed",
  disposition: "graduated",
  monitors: { assessment: { state: "certified", kind: "cold" } },
};

test(
  "a learner authors confined drills until both held-out skills pass; reversing subscriptions preserves the history",
  async () => {
    const first = await runCourse({ config: course, reverse: false });
    expect(first.cut).toMatchObject(SUCCESS);
    expect(first.labels).toEqual([1, 0, 1]);
    expect(first.writes).toEqual(["revision-1", "revision-2", "revision-3"]);
    expect(first.slots).toEqual(course.units.map((unit) => unit.size));
    expect(first.trace.filter((row) => row.action === "exercise").map((row) => row.outcome)).toEqual([
      "gym.attached",
      "gym.attached",
      "gym.attached",
    ]);
    expect(first.trace.filter((row) => row.action === "trainer.seed").map((row) => row.outcome)).toEqual([
      "student.ready",
    ]);
    expect(first.trace.filter((row) => row.action === "examiner.examine").map((row) => row.outcome)).toEqual([
      "exam.continue",
      "exam.continue",
      "exam.passed",
    ]);
    const second = await runCourse({ config: course, reverse: true });
    expect(second.cut).toMatchObject(SUCCESS);
    expect(second.trace).toEqual(first.trace);
    expect(second.reports).toEqual(first.reports);
    expect(second.labels).toEqual(first.labels);
    expect(second.slots).toEqual(first.slots);
  },
  TIMEOUT_MS,
);

test(
  "a reused starter receipt cannot open the seed update",
  async () => {
    const run = await runCourse({ config: course, reverse: false, duplicate: true });
    expect(run.labels).toEqual([1, 0]);
    expect(run.trace.map((row) => row.outcome)).toEqual([
      "episode.finished",
      "episode.finished",
      "episode.invalid",
    ]);
    expect(run.cut.disposition).toBe("failure");
  },
  TIMEOUT_MS,
);

test(
  "renaming a retired artifact cannot spend another exam",
  async () => {
    const run = await runCourse({ config: course, reverse: false, recycle: true });
    expect(run.cut.disposition).toBe("failure");
    expect(run.reports.map((row) => row.checkpoint)).toEqual(["revision-2"]);
    expect(run.trace.at(-1)?.outcome).toBe("exam.incomplete");
  },
  TIMEOUT_MS,
);

test(
  "the examiner, not an assumed number of rounds, ends a course",
  async () => {
    const early = await runCourse({
      config: { ...course, measures: [measurement({ clean: 90, left: 10, right: 10 })] },
      reverse: false,
    });
    expect(early.cut).toMatchObject(SUCCESS);
    expect(early.writes).toEqual(["revision-1"]);
    const exhausted = await runCourse({
      config: {
        ...course,
        measures: [
          measurement({ clean: 96, left: 0, right: 11 }),
          measurement({ clean: 99, left: 9, right: 10 }),
          measurement({ clean: 100, left: 12, right: 8 }),
        ],
      },
      reverse: false,
    });
    expect(exhausted.cut.disposition).toBe("exhausted");
    expect(exhausted.cut.monitors?.assessment?.state).toBe("idle");
  },
  TIMEOUT_MS,
);

test("the evidence gate rejects a skipped or recycled update before consuming the correct proof", () => {
  const anchor = {
    checkpoint: "a",
    digest: digest("A"),
    generation: 0,
    parent: "",
    practice: "",
    operation: "",
  };
  const seed = {
    checkpoint: "b",
    digest: digest("B"),
    generation: 1,
    parent: anchor.digest,
    practice: "start",
    operation: "seed",
  };
  const examiner = new Examiner(seed, anchor);
  const candidate = {
    checkpoint: "c",
    digest: digest("C"),
    generation: 2,
    parent: seed.digest,
    practice: "p1",
    operation: "learn",
  };
  const proof = { practice: "p1", operation: "learn", bytes: "C" };
  for (const patch of [
    { parent: anchor.digest },
    { generation: 3 },
    { checkpoint: "a" },
    { practice: "start" },
    { operation: "other" },
  ]) {
    expect(examiner.admit({ ...candidate, ...patch }, proof)).toBe(false);
  }
  expect(examiner.admit(candidate, proof)).toBe(true);
  const next = {
    ...candidate,
    checkpoint: "d",
    generation: 3,
    parent: candidate.digest,
    practice: "p2",
    operation: "again",
  };
  for (const bytes of ["A", "B", "C"]) {
    expect(
      examiner.admit({ ...next, digest: digest(bytes) }, { practice: "p2", operation: "again", bytes }),
    ).toBe(false);
  }
  expect(
    examiner.admit(
      { ...next, digest: digest("D"), practice: "p1" },
      { practice: "p1", operation: "again", bytes: "D" },
    ),
  ).toBe(false);
});

test("the evaluator requires distinct matched arms and complete, damage-free evidence", () => {
  const report = probe("candidate", measurement({ clean: 93, left: 11, right: 11 }));
  expect(grade(report, "candidate")).toBe("passed");
  expect(grade(report, "old")).toBe("incomplete");
  expect(grade({ ...report, evaluated: 99 }, "candidate")).toBe("incomplete");
  expect(grade({ ...report, damaged: 1 }, "candidate")).toBe("continue");
  expect(
    grade({ ...report, transfer: report.transfer.map((arm) => ({ ...arm, family: "same" })) }, "candidate"),
  ).toBe("incomplete");
});
