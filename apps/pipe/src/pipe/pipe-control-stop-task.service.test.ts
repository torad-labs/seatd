import { expect, test } from "bun:test";
import type { PipeControlOutcome } from "@seatd/protocol/pipe-control-wire";
import { manualPipeTimer } from "./_manual-pipe-timer.ts";
import { makeFakeChild } from "./_pipe-fake-child.ts";
import {
  createLocalScene,
  FIRST_PID,
  hasLineWith,
  initLine,
  MARKER_LINE,
  OTHER_HARNESS_MODEL,
  refuseSwap,
  SECOND_PID,
  USER_LINE,
  uuidsOf,
} from "./_pipe-local-control-scene.ts";
import { answerLine } from "./_pipe-mode-scene.ts";
import { until } from "./_pipe-scene.ts";
import type { PipeChild } from "./pipe-run.types.ts";

/*
 * `stopTask`: the launcher asks its program to stop one background task with Desktop's own `stop_task`, and tells
 * seatd what the program answered. Desktop never asked, so it sees no answer; it sees the task end, which the program
 * tells it as it does when Desktop stops one.
 */

const TASK = "b1d5ag194";
const REQUEST = "seatd-pipe-stop-task-t1";
const SHORT_TIMEOUT_MS = 100;
const BUDGET_MS = 30_000;
/** What a stop comes to when its program stopped without a word on it: no refusal, since the program made none. */
const NEVER_ANSWERED: PipeControlOutcome = {
  id: "ctrl-1",
  ok: false,
  errorKind: "uncertain",
  reason: "the program stopped before it answered stop_task; the task may still stop",
};
const TASK_ENDED = JSON.stringify({
  type: "system",
  subtype: "task_notification",
  ...Object.fromEntries([["task_id", TASK]]),
  status: "stopped",
});

function refusalLine(error: string): string {
  return JSON.stringify({
    type: "control_response",
    response: { subtype: "error", ...Object.fromEntries([["request_id", REQUEST]]), error },
  });
}

function scene(stopTaskTimeoutMs?: number): ReturnType<typeof createLocalScene> {
  return createLocalScene({
    callerLines: [initLine("init-1"), USER_LINE],
    uuid: uuidsOf("t1"),
    start: refuseSwap,
    ...(stopTaskTimeoutMs !== undefined && { stopTaskTimeoutMs }),
  });
}

/** Until every step already under way has run as far as it can without the clock or the program. */
function settled(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** A stop of the task with the request already in the program's hands. */
async function stopping(on: Awaited<ReturnType<typeof scene>>): Promise<{
  readonly outcome: ReturnType<typeof on.control.execute>;
}> {
  const outcome = on.control.execute({ id: "ctrl-1", kind: "stopTask", task: TASK });
  await until(() => hasLineWith(on.first.stdinLines, REQUEST), "stop_task sent");
  return { outcome };
}

test("a task is stopped while a turn runs, and Desktop sees it end but not the answer it never asked for", async () => {
  const seat = await scene();
  expect(seat.openTurn.isTurnOpen()).toBe(true);
  const { outcome } = await stopping(seat);
  const asked = seat.first.stdinLines.find((line) => line.includes(REQUEST)) ?? "";
  expect(JSON.parse(asked)).toEqual({
    type: "control_request",
    ...Object.fromEntries([["request_id", REQUEST]]),
    request: { subtype: "stop_task", ...Object.fromEntries([["task_id", TASK]]) },
  });

  seat.first.say(TASK_ENDED);
  seat.first.say(answerLine(REQUEST, "success"));
  seat.first.say(MARKER_LINE);

  expect(await outcome).toEqual({ id: "ctrl-1", ok: true, via: "pipe" });
  await until(() => hasLineWith(seat.toDesktop, "marker"), "the program's later output reached Desktop");
  expect(seat.toDesktop).toContain(TASK_ENDED);
  expect(hasLineWith(seat.toDesktop, REQUEST)).toBe(false);
  expect(seat.openTurn.isTurnOpen()).toBe(true);
  await seat.finish(seat.first);
});

test("the program's refusal comes back in its own words and never reaches Desktop", async () => {
  const seat = await scene();
  const { outcome } = await stopping(seat);
  seat.first.say(refusalLine("No task found with that id"));
  seat.first.say(MARKER_LINE);

  expect(await outcome).toEqual({
    id: "ctrl-1",
    ok: false,
    errorKind: "refused",
    reason: "No task found with that id",
  });
  await until(() => hasLineWith(seat.toDesktop, "marker"), "the program's later output reached Desktop");
  expect(hasLineWith(seat.toDesktop, REQUEST)).toBe(false);
  await seat.finish(seat.first);
});

test("a stop is unconfirmed at once when its program ends, its launcher stops or its write fails", async () => {
  const ended = await scene();
  const { outcome: unanswered } = await stopping(ended);
  await ended.finish(ended.first);
  await ended.openTurn.drain();
  expect(await unanswered).toEqual(NEVER_ANSWERED);
  expect(hasLineWith(ended.toDesktop, REQUEST)).toBe(false);

  const left = await scene();
  const { outcome: abandoned } = await stopping(left);
  left.control.stop();
  expect(await abandoned).toMatchObject({
    ok: false,
    errorKind: "uncertain",
    reason: expect.stringContaining("launcher stopped"),
  });
  await left.finish(left.first);

  const first = makeFakeChild(FIRST_PID, { failOn: "stop_task" });
  // Its clock never moves, so no deadline settles this one.
  const broken = await createLocalScene({
    callerLines: [initLine("init-broken")],
    uuid: uuidsOf("t1"),
    start: refuseSwap,
    first,
    timer: manualPipeTimer(),
  });
  expect(await broken.control.execute({ id: "ctrl-1", kind: "stopTask", task: TASK })).toMatchObject({
    ok: false,
    errorKind: "uncertain",
    reason: expect.stringContaining("failed part way"),
  });
  await broken.finish(first);
});

test("a stop is unconfirmed when a model switch replaces its program before it answers", async () => {
  const second = makeFakeChild(SECOND_PID);
  const seat = await createLocalScene({
    callerLines: [initLine("init-1")],
    uuid: uuidsOf("t1"),
    start: (): PipeChild => second.child,
  });
  const { outcome } = await stopping(seat);
  const switching = JSON.stringify({
    type: "control_request",
    ...Object.fromEntries([["request_id", "desktop-switch"]]),
    request: { subtype: "set_model", model: OTHER_HARNESS_MODEL },
  });
  seat.callerSays(`${switching}\n`);

  expect(await outcome).toEqual(NEVER_ANSWERED);
  expect(hasLineWith(seat.toDesktop, REQUEST)).toBe(false);
  await seat.finish(second);
});

/** A stop whose time runs out while the program holds back its input at the line with `holdOn`, then reads on. */
async function heldPastDeadline(holdOn: string): Promise<{
  readonly outcome: PipeControlOutcome;
  readonly isWrittenInTime: boolean;
  readonly isWrittenLater: boolean;
  readonly hasLanded: boolean;
}> {
  const timer = manualPipeTimer();
  const first = makeFakeChild(FIRST_PID, { holdOn });
  const seat = await createLocalScene({
    callerLines: [initLine("init")],
    uuid: uuidsOf("t1"),
    start: refuseSwap,
    first,
    stopTaskTimeoutMs: BUDGET_MS,
    timer,
  });
  seat.callerSays(`${JSON.stringify({ type: "keep_alive", note: "unread" })}\n`);
  await until(() => hasLineWith(first.attempted, "unread"), "Desktop's line went to the program");
  const pending = seat.control.execute({ id: "ctrl-1", kind: "stopTask", task: TASK });
  await settled();
  const isWrittenInTime = hasLineWith(first.attempted, REQUEST);
  timer.advance(BUDGET_MS);
  const outcome = await pending;
  first.release();
  seat.callerSays(`${JSON.stringify({ type: "keep_alive", note: "after" })}\n`);
  await until(() => hasLineWith(first.stdinLines, "after"), "Desktop's next line reached the program");
  await seat.finish(first);
  return {
    outcome,
    isWrittenInTime,
    isWrittenLater: hasLineWith(first.attempted, REQUEST),
    hasLanded: hasLineWith(first.stdinLines, REQUEST),
  };
}

test("past its deadline a stop may still happen only if its write was under way, and Desktop never sees a late answer", async () => {
  const seat = await scene(SHORT_TIMEOUT_MS);
  const { outcome } = await stopping(seat);
  expect(await outcome).toMatchObject({
    ok: false,
    errorKind: "uncertain",
    reason: expect.stringContaining("the task may still stop"),
  });
  seat.first.say(answerLine(REQUEST, "success"));
  seat.first.say(MARKER_LINE);
  await until(() => hasLineWith(seat.toDesktop, "marker"), "the program's later output reached Desktop");
  expect(hasLineWith(seat.toDesktop, REQUEST)).toBe(false);
  await seat.finish(seat.first);

  for (const [phase, holdOn, isUnderWay, errorKind, reason] of [
    ["queued behind Desktop", "unread", false, "transport", "not sent and the task goes on"],
    ["writing to program", "stop_task", true, "uncertain", "may still stop"],
  ] as const) {
    expect(await heldPastDeadline(holdOn), phase).toEqual({
      outcome: { id: "ctrl-1", ok: false, errorKind, reason: expect.stringContaining(reason) },
      isWrittenInTime: isUnderWay,
      isWrittenLater: isUnderWay,
      hasLanded: isUnderWay,
    });
  }
});
