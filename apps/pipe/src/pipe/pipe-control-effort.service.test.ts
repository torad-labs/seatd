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
import { PIPE_EFFORT_FALLBACK_NOTE } from "./pipe-control-writes.policy.ts";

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

test("pipeSetEffort sends apply_flag_settings to the program and absorbs its answer", async () => {
  const scene = await createLocalScene({
    callerLines: [initLine("init-e")],
    uuid: uuidsOf("eff-1"),
    start: refuseSwap,
  });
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

test("a program that refuses the level says why", async () => {
  const refusing = await createLocalScene({
    callerLines: [initLine("init-r")],
    uuid: uuidsOf("eff-3"),
    start: refuseSwap,
  });
  const refused = refusing.control.execute({ id: "ctrl-no", kind: "pipeSetEffort", effort: "max" });
  await until(() => hasLineWith(refusing.first.stdinLines, `${EFFORT_ID_PREFIX}eff-3`), "the write was sent");
  refusing.first.say(refusalLine(`${EFFORT_ID_PREFIX}eff-3`, 'no "max" for this model'));
  expect(await refused).toEqual({
    id: "ctrl-no",
    ok: false,
    reason: 'no "max" for this model',
    errorKind: "refused",
  });
  await refusing.finish(refusing.first);
});

test("an unanswered write may still take effect", async () => {
  const silent = await createLocalScene({
    callerLines: [initLine("init-s")],
    uuid: uuidsOf("eff-4"),
    start: refuseSwap,
    pipeTimeoutMs: SHORT_PIPE_TIMEOUT_MS,
  });
  const unanswered = await silent.control.execute({ id: "ctrl-quiet", kind: "pipeSetEffort", effort: "low" });
  expect(unanswered).toMatchObject({ id: "ctrl-quiet", ok: false, errorKind: "uncertain" });
  expect(unanswered.ok === false && unanswered.reason).toContain("may still take effect");
  await silent.finish(silent.first);
});
