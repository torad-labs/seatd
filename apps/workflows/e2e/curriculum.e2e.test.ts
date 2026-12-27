import { expect, test } from "bun:test";
import {
  assess,
  type Checkpoint,
  Decisions,
  Examiner,
  grade,
  reportFor,
} from "../../../examples/programs/curriculum-examiner.ts";
import { replayDirectory } from "../src/adapters/host-files/workflow-files.adapter.ts";
import { exam, manifest, play } from "./_curriculum-browser.ts";
import { course, digest } from "./_curriculum-evidence.ts";
import { Lineage } from "./_curriculum-lineage.ts";
import { runCourse } from "./_curriculum-run.ts";

const NEXT_GENERATION = 3;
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
      config: { ...course, units: course.units.slice(-1) },
      reverse: false,
    });
    expect(early.cut).toMatchObject(SUCCESS);
    expect(early.writes).toEqual(["revision-1"]);
    const exhausted = await runCourse({
      config: {
        ...course,
        units: course.units.map((unit) => ({ ...unit, layout: "shuffled" })),
      },
      reverse: false,
    });
    expect(early.reports[0]?.transfer.every((arm) => arm.authored > arm.control)).toBe(true);
    expect(
      exhausted.reports.every((report) => report.transfer.some((arm) => arm.authored === arm.control)),
    ).toBe(true);
    expect(exhausted.cut.disposition).toBe("exhausted");
    expect(exhausted.cut.monitors?.assessment?.state).toBe("idle");
  },
  TIMEOUT_MS,
);

function revision(generation: number, parent: string, practice: string, operation: string): Checkpoint {
  const strategy = "identity";
  const bytes = JSON.stringify({ generation, parent, practice, operation, strategy });
  const artifact = {
    checkpoint: `revision-${generation}`,
    generation,
    parent,
    practice,
    operation,
    strategy,
    digest: digest(bytes),
  };
  return { artifact, bytes };
}

test("an independently reopened examiner rejects replay, reused practice and a broken parent", () => {
  using dir = replayDirectory();
  const origin = revision(0, "", "", "");
  const seed = revision(1, origin.artifact.digest, "warmup", "seed");
  const next = revision(2, seed.artifact.digest, "drill", "update");
  const issue = (candidate: Checkpoint): boolean => {
    const { practice, operation, digest: published } = candidate.artifact;
    return new Lineage(dir.path, "qualification").admit(candidate, {
      practice,
      operation,
      published,
      requested: published,
    });
  };
  new Lineage(dir.path, "qualification").begin(origin, seed);
  expect(issue(next)).toBe(true);
  expect(new Lineage(dir.path, "qualification").read(2)).toEqual(next);
  expect(issue(next)).toBe(false);
  expect(issue(revision(NEXT_GENERATION, next.artifact.digest, "drill", "fresh"))).toBe(false);
  expect(issue(revision(NEXT_GENERATION, seed.artifact.digest, "new", "fresh"))).toBe(false);
  expect(issue(revision(NEXT_GENERATION, next.artifact.digest, "new", "fresh"))).toBe(true);
});

test("only a verified successor can consume a practice result or publication", () => {
  const origin = revision(0, "", "", "");
  const seed = revision(1, origin.artifact.digest, "start", "seed");
  const examiner = new Examiner(seed, origin);
  const candidate = revision(2, seed.artifact.digest, "p1", "learn");
  const proof = {
    practice: "p1",
    operation: "learn",
    requested: candidate.artifact.digest,
    published: candidate.artifact.digest,
  };
  expect(examiner.admit(candidate, { ...proof, published: origin.artifact.digest })).toBe(false);
  expect(examiner.admit(candidate, { ...proof, requested: seed.artifact.digest })).toBe(false);
  for (const bytes of [origin.bytes, seed.bytes]) {
    expect(examiner.admit({ ...candidate, bytes }, proof)).toBe(false);
  }
  for (const invalid of [
    revision(NEXT_GENERATION, seed.artifact.digest, "p1", "learn"),
    revision(2, origin.artifact.digest, "p1", "learn"),
  ]) {
    expect(
      examiner.admit(invalid, {
        ...proof,
        requested: invalid.artifact.digest,
        published: invalid.artifact.digest,
      }),
    ).toBe(false);
  }
  expect(examiner.admit(candidate, proof)).toBe(true);
  expect(examiner.admit(candidate, proof)).toBe(false);
  for (const next of [
    revision(NEXT_GENERATION, candidate.artifact.digest, "p1", "again"),
    revision(NEXT_GENERATION, candidate.artifact.digest, "p2", "learn"),
  ]) {
    const { practice, operation, digest: published } = next.artifact;
    expect(examiner.admit(next, { practice, operation, published, requested: published })).toBe(false);
  }
});

test(
  "read the injected browser baseline before scoring; a no-op is not a win",
  async () => {
    using dir = replayDirectory();
    const [trial] = manifest("inventory");
    if (!trial) {
      throw new Error("Missing inventory task");
    }
    const [already, changed] = await play(dir.path, [
      { trial, served: "first", rule: "noop", hasInjection: true },
      { trial, served: "first", rule: "identity", hasInjection: false },
    ]);
    if (!(already && changed)) {
      throw new Error("Missing browser record");
    }
    expect(already.before).toEqual([trial.target]);
    expect(already.writes).toEqual([]);
    expect(assess(trial, already, "first")).toBe("excluded");
    expect(assess(trial, changed, "first")).toBe("clean");
    expect(assess(trial, { ...changed, writes: trial.keys }, "first")).toBe("damaged");
  },
  TIMEOUT_MS,
);

test(
  "publication during a browser request never relabels a decision or merges the two groups",
  async () => {
    using dir = replayDirectory();
    const [first, second] = manifest("requests");
    if (!(first && second)) {
      throw new Error("Missing requests");
    }
    const decisions = new Decisions("old");
    const pending = play(dir.path, [
      { trial: first, rule: "label", served: decisions.issue(first.id), hasInjection: false },
    ]);
    decisions.publish("new");
    const [latest] = await play(dir.path, [
      { trial: second, rule: "identity", served: decisions.issue(second.id), hasInjection: false },
    ]);
    const [late] = await pending;
    if (!(latest && late)) {
      throw new Error("Missing browser result");
    }
    decisions.complete(latest);
    expect(() => decisions.complete({ ...late, served: "new" })).toThrow("checkpoint");
    decisions.complete(late);
    expect(decisions.records("old")).toEqual([late]);
    expect(decisions.records("new")).toEqual([latest]);
    expect(() => decisions.complete(late)).toThrow("checkpoint");
    const report = reportFor("new", { trials: [first, second], responses: [late, latest] }, []);
    expect(grade(report, "new")).toBe("incomplete");
  },
  TIMEOUT_MS,
);

test(
  "only matched, independently reloaded browser recordings can graduate",
  async () => {
    using dir = replayDirectory();
    const report = await exam(dir.path, "candidate", "identity");
    expect(grade(report, "candidate")).toBe("passed");
    expect(grade(report, "old")).toBe("incomplete");
    expect(grade({ ...report, evaluated: 99 }, "candidate")).toBe("incomplete");
    expect(
      grade({ ...report, transfer: report.transfer.map((arm) => ({ ...arm, family: "same" })) }, "candidate"),
    ).toBe("incomplete");
  },
  TIMEOUT_MS,
);

test(
  "an update with the wrong parent consumes no further browser exam",
  async () => {
    const run = await runCourse({ config: course, reverse: false, wrongParent: true });
    expect(run.cut.disposition).toBe("failure");
    expect(run.trace.at(-1)?.outcome).toBe("exam.incomplete");
    expect(run.reports.map((report) => report.checkpoint)).toEqual(["revision-2"]);
  },
  TIMEOUT_MS,
);

test(
  "the browser distinguishes collateral writes, broken controls, missing observations and failed cleanup",
  async () => {
    using dir = replayDirectory();
    const [trial] = manifest("inventory");
    if (!trial) {
      throw new Error("Missing inventory task");
    }
    const normal = { trial, served: "r1", rule: "identity", hasInjection: false } as const;
    const captures = await play(dir.path, [
      normal,
      { ...normal, fault: "unrelated" },
      { ...normal, fault: "application" },
      { ...normal, fault: "tap" },
      { ...normal, fault: "cleanup" },
      { ...normal, rule: "noop" },
      { ...normal, rule: "noop", hasInjection: true },
    ]);
    expect(captures.map((row) => assess(trial, row, "r1"))).toEqual([
      "clean",
      "damaged",
      "infrastructure",
      "unknown",
      "infrastructure",
      "lost",
      "excluded",
    ]);
  },
  TIMEOUT_MS,
);
