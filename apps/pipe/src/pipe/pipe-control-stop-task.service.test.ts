import { expect, test } from "bun:test";
import {
  createLocalScene,
  hasLineWith,
  initLine,
  MARKER_LINE,
  okResponseLine,
  refuseSwap,
  SHORT_PIPE_TIMEOUT_MS,
  USER_LINE,
  uuidsOf,
} from "./_pipe-local-control-scene.ts";
import { until } from "./_pipe-scene.ts";

/*
 * `stopTask`: the launcher asks its program to stop one background task with Desktop's own `stop_task`, and tells
 * seatd what the program answered. Desktop never asked, so it sees no answer; it sees the task end, which the program
 * tells it as it does when Desktop stops one.
 */

const TASK = "b1d5ag194";
const REQUEST = "seatd-pipe-stop-task-t1";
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

function scene(pipeTimeoutMs?: number): ReturnType<typeof createLocalScene> {
  return createLocalScene({
    callerLines: [initLine("init-1"), USER_LINE],
    uuid: uuidsOf("t1"),
    start: refuseSwap,
    ...(pipeTimeoutMs !== undefined && { pipeTimeoutMs }),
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
  seat.first.say(okResponseLine(REQUEST));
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

test("a program that ends before it answers refuses the stop, and Desktop is told nothing of it", async () => {
  const seat = await scene();
  const { outcome } = await stopping(seat);
  await seat.finish(seat.first);
  await seat.openTurn.drain();

  expect(await outcome).toMatchObject({ id: "ctrl-1", ok: false, reason: expect.stringContaining("exited") });
  expect(hasLineWith(seat.toDesktop, REQUEST)).toBe(false);
});

test("a stop the program leaves unanswered may still happen, and its late answer never reaches Desktop", async () => {
  const seat = await scene(SHORT_PIPE_TIMEOUT_MS);
  const { outcome } = await stopping(seat);
  expect(await outcome).toMatchObject({
    ok: false,
    errorKind: "uncertain",
    reason: expect.stringContaining("the task may still stop"),
  });

  seat.first.say(okResponseLine(REQUEST));
  seat.first.say(MARKER_LINE);
  await until(() => hasLineWith(seat.toDesktop, "marker"), "the program's later output reached Desktop");
  expect(hasLineWith(seat.toDesktop, REQUEST)).toBe(false);
  await seat.finish(seat.first);
});
