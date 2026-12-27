import { expect, test } from "bun:test";
import { course } from "./_curriculum-evidence.ts";
import { runCourse } from "./_curriculum-run.ts";

const TIMEOUT_MS = 180_000;

test(
  "a daemon crash after the second drill applies preserves lineage, one attachment return and exact replay",
  async () => {
    const result = await runCourse({ config: course, reverse: false, interrupt: 2 });
    expect(result.cut.disposition).toBe("graduated");
    expect(result.slots).toEqual(course.units.map((unit) => unit.size));
    expect(result.reports.map((report) => report.checkpoint)).toEqual([
      "revision-2",
      "revision-3",
      "revision-4",
    ]);
    expect(result.trace.filter((row) => row.action === "exercise")).toEqual(
      course.units.map(() => ({ action: "exercise", outcome: "gym.attached" })),
    );
  },
  TIMEOUT_MS,
);
