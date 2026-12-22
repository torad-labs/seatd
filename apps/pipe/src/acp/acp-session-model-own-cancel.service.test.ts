import { expect, test } from "bun:test";
import { echoedOf, resultOf, type Trace, type TraceEvent } from "./_acp-model-trace.ts";
import { result } from "./_acp-model-trace-lines.ts";
import { GIVEN_BACK_EXCEPTIONS } from "./_acp-session-given-back-exceptions.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import { isReadAfterOwnCancelThenFailed } from "./_acp-session-model-conditions.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";

test("a message read after agy's own cancel is excused only when its own turn showed it and then failed", async () => {
  const exception = GIVEN_BACK_EXCEPTIONS.find(
    (candidate) => candidate.holdsFor === isReadAfterOwnCancelThenFailed,
  );
  if (exception === undefined) {
    throw new Error("the own-cancel failed-turn exception is missing");
  }
  const found = await runModel(exception.minimal, exception.flags);
  expect(unexcused(found)).toEqual([]);
  const lost =
    "a message agy let go of unread is given to agy again: a message agy held only as the copy it kept, which it reads and does not act on (user-2)";
  const isEchoOfLost = (event: TraceEvent): boolean =>
    event.kind === "frame" && echoedOf(event.line) === "user-2";
  const isReadOfLost = (event: TraceEvent): boolean => event.kind === "read" && event.prompt === 2;
  const endAt = found.trace.findIndex(
    (event) => event.kind === "frame" && resultOf(event.line)?.uuid === "user-1",
  );
  const turnEnd = found.trace[endAt];
  const echoed = found.trace.find(isEchoOfLost);
  if (turnEnd?.kind !== "frame" || echoed === undefined) {
    throw new Error("the run showed no message or ended no turn");
  }
  const endedAs = (line: TraceEvent): Trace => found.trace.toSpliced(endAt, 1, line);
  const unshown = found.trace.filter((event) => !isEchoOfLost(event));
  const reported: readonly Trace[] = [
    endedAs(result("user-1")),
    endedAs(result("user-3", true)),
    found.trace.filter((event) => !isReadOfLost(event)),
    unshown,
    unshown.toSpliced(unshown.indexOf(turnEnd) + 1, 0, echoed),
  ];
  for (const trace of reported) {
    expect(unexcused({ violations: violationsOf(trace, { isEnd: true }), trace })).toContain(lost);
  }
  const cancelled = found.trace.toSpliced(
    found.trace.findIndex((event) => event.kind === "prompt_end" && event.prompt === 2),
    0,
    { kind: "cancel", launch: 0 },
  );
  expect(isReadAfterOwnCancelThenFailed(found.trace, "user-2")).toBe(true);
  expect(isReadAfterOwnCancelThenFailed(cancelled, "user-2")).toBe(false);
});
