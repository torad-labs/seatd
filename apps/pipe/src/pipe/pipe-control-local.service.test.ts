import { expect, test } from "bun:test";
import { makeFakeChild } from "./_pipe-fake-child.ts";
import {
  createLocalScene,
  hasLineWith,
  initLine,
  MARKER_LINE,
  OTHER_HARNESS_MODEL,
  okResponseLine,
  ROLLBACK_PID,
  refuseSwap,
  SAME_HARNESS_MODEL,
  SECOND_PID,
  SET_MODEL_ID_PREFIX,
  SHORT_PIPE_TIMEOUT_MS,
  USER_LINE,
  uuidsOf,
} from "./_pipe-local-control-scene.ts";
import { until } from "./_pipe-scene.ts";
import { PIPE_FALLBACK_NOTE } from "./pipe-control-writes.policy.ts";
import type { PipeChild } from "./pipe-run.types.ts";

test("pipeSetModel holds while turn is open, swaps cross-harness on idle, and absorbs response", async () => {
  const second = makeFakeChild(SECOND_PID);
  const startedArgvs: (readonly string[])[] = [];
  const scene = await createLocalScene({
    callerLines: [initLine("init-1"), USER_LINE],
    uuid: uuidsOf("swap-1"),
    start: (argv: readonly string[]): PipeChild => {
      startedArgvs.push(argv);
      return second.child;
    },
  });
  expect(scene.openTurn.isTurnOpen()).toBe(true);
  const switching = scene.control.execute({
    id: "ctrl-swap",
    kind: "pipeSetModel",
    model: OTHER_HARNESS_MODEL,
  });
  scene.first.say(MARKER_LINE);
  await until(() => hasLineWith(scene.toDesktop, "marker"), "the open turn's output reached Desktop");
  expect(startedArgvs).toHaveLength(0);
  expect(hasLineWith(scene.first.stdinLines, SET_MODEL_ID_PREFIX)).toBe(false);

  scene.first.say(JSON.stringify({ type: "result", subtype: "success" }));
  await until(
    () => hasLineWith(second.stdinLines, "seatd-pipe-set-model-swap-1"),
    "set_model reached the swap",
  );
  expect(startedArgvs).toHaveLength(1);
  expect(startedArgvs[0]).toContain("--acp=/usr/bin/claude");
  expect(startedArgvs[0]).toContain(`--model=${OTHER_HARNESS_MODEL}`);

  second.say(okResponseLine("seatd-pipe-set-model-swap-1"));
  expect(await switching).toEqual({ id: "ctrl-swap", ok: true, via: "pipe", note: PIPE_FALLBACK_NOTE });
  expect(hasLineWith(scene.toDesktop, "seatd-pipe-set-model-swap-1")).toBe(false);
  await scene.finish(second);
});

test("pipeSetModel passes same-harness set_model to current child and absorbs response", async () => {
  const scene = await createLocalScene({
    callerLines: [initLine("init-s")],
    uuid: uuidsOf("same-1"),
    start: refuseSwap,
  });
  const pending = scene.control.execute({ id: "ctrl-same", kind: "pipeSetModel", model: SAME_HARNESS_MODEL });
  await until(() => hasLineWith(scene.first.stdinLines, "seatd-pipe-set-model-same-1"), "set_model was sent");
  scene.first.say(okResponseLine("seatd-pipe-set-model-same-1"));
  expect(await pending).toEqual({ id: "ctrl-same", ok: true, via: "pipe", note: PIPE_FALLBACK_NOTE });
  expect(hasLineWith(scene.toDesktop, "seatd-pipe-set-model-same-1")).toBe(false);
  await scene.finish(scene.first);
});

test("pipeSetModel absorbs rollback control_response(error) when cross-harness swap fails", async () => {
  const rolledBack = makeFakeChild(ROLLBACK_PID);
  let calls = 0;
  const scene = await createLocalScene({
    callerLines: [initLine("init-rb")],
    uuid: uuidsOf("rb-1"),
    start: (): PipeChild => {
      calls += 1;
      if (calls === 1) {
        throw new Error("boom: translator missing");
      }
      return rolledBack.child;
    },
  });
  const outcome = await scene.control.execute({
    id: "ctrl-rb",
    kind: "pipeSetModel",
    model: OTHER_HARNESS_MODEL,
  });
  expect(outcome).toMatchObject({
    ok: false,
    errorKind: "refused",
    reason: expect.stringContaining("could not be started"),
  });
  expect(hasLineWith(scene.toDesktop, "seatd-pipe-set-model-rb-1")).toBe(false);
  await scene.finish(rolledBack);
});

test("a swap whose replacement closed its input as set_model was written goes back, and the daemon hears the switch was refused", async () => {
  // The replacement starts and takes the replayed lines, then its input closes as set_model is written to it.
  const second = makeFakeChild(SECOND_PID, { failOn: "set_model" });
  const startedArgvs: (readonly string[])[] = [];
  const scene = await createLocalScene({
    callerLines: [initLine("init-fs")],
    uuid: uuidsOf("fs-1"),
    start: (argv: readonly string[]): PipeChild => {
      startedArgvs.push(argv);
      return second.child;
    },
  });
  const outcome = await scene.control.execute({
    id: "ctrl-fs",
    kind: "pipeSetModel",
    model: OTHER_HARNESS_MODEL,
  });
  await second.child.exited;
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  await scene.openTurn.drain();
  expect(hasLineWith(scene.toDesktop, "seatd-pipe-set-model-fs-1")).toBe(false);
  expect(outcome).toMatchObject({
    ok: false,
    errorKind: "refused",
    reason: expect.stringContaining("stopped before it took the switch, so the model was not changed"),
  });
  expect(startedArgvs).toHaveLength(2);
  expect(startedArgvs[1]).toContain("--resume=sess-1");
});

test("a switch the program answered leaves nothing for a later swap to answer Desktop for", async () => {
  const second = makeFakeChild(SECOND_PID);
  const scene = await createLocalScene({
    callerLines: [initLine("init-twice")],
    uuid: uuidsOf("first", "second"),
    start: (): PipeChild => second.child,
  });
  const same = scene.control.execute({ id: "ctrl-1", kind: "pipeSetModel", model: SAME_HARNESS_MODEL });
  await until(
    () => hasLineWith(scene.first.stdinLines, "seatd-pipe-set-model-first"),
    "first set_model sent",
  );
  scene.first.say(okResponseLine("seatd-pipe-set-model-first"));
  expect(await same).toMatchObject({ ok: true });

  const swapped = scene.control.execute({ id: "ctrl-2", kind: "pipeSetModel", model: OTHER_HARNESS_MODEL });
  await until(() => hasLineWith(second.stdinLines, "seatd-pipe-set-model-second"), "second set_model sent");
  second.say(okResponseLine("seatd-pipe-set-model-second"));
  expect(await swapped).toMatchObject({ ok: true });
  second.say(MARKER_LINE);
  await until(() => hasLineWith(scene.toDesktop, "marker"), "the replacement's output reached Desktop");
  expect(hasLineWith(scene.toDesktop, SET_MODEL_ID_PREFIX)).toBe(false);
  await scene.finish(second);
});

test("a set_model answer that comes after the switch gave up never reaches Desktop", async () => {
  const scene = await createLocalScene({
    callerLines: [initLine("init-late")],
    uuid: uuidsOf("late"),
    start: refuseSwap,
    pipeTimeoutMs: SHORT_PIPE_TIMEOUT_MS,
  });
  const outcome = await scene.control.execute({
    id: "ctrl-late",
    kind: "pipeSetModel",
    model: SAME_HARNESS_MODEL,
  });
  expect(outcome).toMatchObject({
    ok: false,
    errorKind: "uncertain",
    reason: expect.stringContaining("may still take effect"),
  });
  expect(hasLineWith(scene.first.stdinLines, "seatd-pipe-set-model-late")).toBe(true);
  scene.first.say(okResponseLine("seatd-pipe-set-model-late"));
  scene.first.say(MARKER_LINE);
  await until(() => hasLineWith(scene.toDesktop, "marker"), "the program's later output reached Desktop");
  expect(hasLineWith(scene.toDesktop, SET_MODEL_ID_PREFIX)).toBe(false);
  await scene.finish(scene.first);
});

test("stopping the launcher settles a switch still waiting for the program's answer", async () => {
  const scene = await createLocalScene({
    callerLines: [initLine("init-stop")],
    uuid: uuidsOf("stop"),
    start: refuseSwap,
  });
  const pending = scene.control.execute({ id: "ctrl-stop", kind: "pipeSetModel", model: SAME_HARNESS_MODEL });
  await until(() => hasLineWith(scene.first.stdinLines, "seatd-pipe-set-model-stop"), "set_model was sent");
  scene.control.stop();
  expect(await pending).toMatchObject({
    ok: false,
    errorKind: "uncertain",
    reason: expect.stringContaining("stopped"),
  });
  await scene.finish(scene.first);
});
