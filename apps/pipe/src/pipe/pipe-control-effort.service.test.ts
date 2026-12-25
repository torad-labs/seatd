import { expect, test } from "bun:test";
import { manualPipeTimer } from "./_manual-pipe-timer.ts";
import { makeFakeChild } from "./_pipe-fake-child.ts";
import {
  createLocalScene,
  hasLineWith,
  initLine,
  MARKER_LINE,
  OTHER_HARNESS_MODEL,
  okResponseLine,
  refuseSwap,
  SECOND_PID,
  SHORT_PIPE_TIMEOUT_MS,
  USER_LINE,
  uuidsOf,
} from "./_pipe-local-control-scene.ts";
import { until } from "./_pipe-scene.ts";
import { PIPE_EFFORT_FALLBACK_NOTE } from "./pipe-control-writes.policy.ts";
import type { PipeChild } from "./pipe-run.types.ts";

/*
 * `pipeSetEffort`: the effort a live seat runs at, set in `seatd-pipe` alone. It goes to the program as the
 * `apply_flag_settings` write Desktop would have sent, waits for an open turn as a model switch does, and its answer
 * is absorbed, so Desktop, which never asked, never sees the request or its reply.
 */

const EFFORT_ID_PREFIX = "seatd-pipe-apply-flag-settings-";

/** The program's answer when it will not take the level, as Claude Code writes one. */
function refusalLine(requestId: string, error: string): string {
  return JSON.stringify({
    type: "control_response",
    response: { subtype: "error", ...Object.fromEntries([["request_id", requestId]]), error },
  });
}

test("a late effort answer cannot confirm a refused correction, and a new level can still be applied", async () => {
  const timer = manualPipeTimer();
  const scene = await createLocalScene({
    timer,
    callerLines: [initLine("init-e")],
    uuid: uuidsOf("eff-4", "eff-3", "eff-1"),
    pipeTimeoutMs: SHORT_PIPE_TIMEOUT_MS,
    start: refuseSwap,
  });
  const unanswered = scene.control.execute({ id: "ctrl-quiet", kind: "pipeSetEffort", effort: "low" });
  await until(
    () => hasLineWith(scene.first.stdinLines, `${EFFORT_ID_PREFIX}eff-4`),
    "low reached the program",
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  timer.advance(SHORT_PIPE_TIMEOUT_MS);
  expect(await unanswered).toMatchObject({
    id: "ctrl-quiet",
    ok: false,
    errorKind: "uncertain",
    reason: expect.stringContaining("may still take effect"),
  });
  const refused = scene.control.execute({ id: "ctrl-no", kind: "pipeSetEffort", effort: "max" });
  await until(() => hasLineWith(scene.first.stdinLines, `${EFFORT_ID_PREFIX}eff-3`), "the write was sent");
  scene.first.say(okResponseLine(`${EFFORT_ID_PREFIX}eff-4`));
  scene.first.say(refusalLine(`${EFFORT_ID_PREFIX}eff-3`, 'no "max" for this model'));
  expect(await refused).toEqual({
    id: "ctrl-no",
    ok: false,
    reason: 'no "max" for this model',
    errorKind: "refused",
  });
  expect(hasLineWith(scene.toDesktop, EFFORT_ID_PREFIX)).toBe(false);

  const pending = scene.control.execute({ id: "ctrl-eff", kind: "pipeSetEffort", effort: "high" });
  await until(() => hasLineWith(scene.first.stdinLines, `${EFFORT_ID_PREFIX}eff-1`), "the write was sent");
  const sent = scene.first.stdinLines.find((line) => line.includes(`${EFFORT_ID_PREFIX}eff-1`)) ?? "";
  expect(JSON.parse(sent)).toMatchObject({
    type: "control_request",
    request: { subtype: "apply_flag_settings", settings: { effortLevel: "high" } },
  });

  scene.first.say(okResponseLine(`${EFFORT_ID_PREFIX}eff-1`));
  expect(await pending).toEqual({
    id: "ctrl-eff",
    ok: true,
    via: "pipe",
    note: PIPE_EFFORT_FALLBACK_NOTE,
  });
  expect(hasLineWith(scene.toDesktop, `${EFFORT_ID_PREFIX}eff-1`)).toBe(false);
  await scene.finish(scene.first);
});

test("pipeSetEffort waits for an open turn to end before it is sent", async () => {
  const scene = await createLocalScene({
    callerLines: [initLine("init-t"), USER_LINE],
    uuid: uuidsOf("eff-2"),
    start: refuseSwap,
  });
  expect(scene.openTurn.isTurnOpen()).toBe(true);
  const pending = scene.control.execute({ id: "ctrl-wait", kind: "pipeSetEffort", effort: "max" });
  scene.first.say(MARKER_LINE);
  await until(() => hasLineWith(scene.toDesktop, "marker"), "the open turn's output reached Desktop");
  expect(hasLineWith(scene.first.stdinLines, EFFORT_ID_PREFIX)).toBe(false);

  scene.first.say(JSON.stringify({ type: "result", subtype: "success" }));
  await until(
    () => hasLineWith(scene.first.stdinLines, `${EFFORT_ID_PREFIX}eff-2`),
    "the write went once the turn ended",
  );
  scene.first.say(okResponseLine(`${EFFORT_ID_PREFIX}eff-2`));
  expect(await pending).toMatchObject({ id: "ctrl-wait", ok: true, via: "pipe" });
  await scene.finish(scene.first);
});

test("an effort whose program was replaced before it answered is refused, since the replacement is given only what was accepted", async () => {
  const second = makeFakeChild(SECOND_PID);
  const scene = await createLocalScene({
    callerLines: [initLine("init-r")],
    uuid: uuidsOf("eff-5"),
    start: (): PipeChild => second.child,
  });
  const pending = scene.control.execute({ id: "ctrl-again", kind: "pipeSetEffort", effort: "high" });
  await until(() => hasLineWith(scene.first.stdinLines, `${EFFORT_ID_PREFIX}eff-5`), "the write was sent");
  const switching = JSON.stringify({
    type: "control_request",
    ...Object.fromEntries([["request_id", "desktop-switch"]]),
    request: { subtype: "set_model", model: OTHER_HARNESS_MODEL },
  });
  scene.callerSays(`${switching}\n`);

  expect(await pending).toEqual({
    id: "ctrl-again",
    ok: false,
    errorKind: "refused",
    reason: "The session was switching models before the program answered, so this was not done.",
  });
  await until(() => hasLineWith(second.stdinLines, "desktop-switch"), "the replacement was given the switch");
  expect(hasLineWith(second.stdinLines, "effortLevel")).toBe(false);
  expect(hasLineWith(scene.toDesktop, EFFORT_ID_PREFIX)).toBe(false);
  await scene.finish(second);
});
