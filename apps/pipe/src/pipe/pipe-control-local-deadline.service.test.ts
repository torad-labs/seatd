import { expect, test } from "bun:test";
import { manualPipeTimer } from "./_manual-pipe-timer.ts";
import { makeFakeChild } from "./_pipe-fake-child.ts";
import {
  createLocalScene,
  FIRST_PID,
  hasLineWith,
  initLine,
  refuseSwap,
  SAME_HARNESS_MODEL,
  SET_MODEL_ID_PREFIX,
  USER_LINE,
  uuidsOf,
} from "./_pipe-local-control-scene.ts";
import { until } from "./_pipe-scene.ts";

/*
 * `pipeSetModel` against its deadline, on a manual clock: what it waits for, how long, and what it says when the
 * time runs out. A failure it reports means set_model was never written, unless it says the switch may still happen.
 */

const BUDGET_MS = 30_000;

/** Until every step already under way has run as far as it can without the clock or the program. */
function settled(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}
const HALF_BUDGET_MS: number = BUDGET_MS / 2;

test("the wait for an open turn gives up at half the budget, so set_model is never sent with none left", async () => {
  const timer = manualPipeTimer();
  const scene = await createLocalScene({
    callerLines: [initLine("init-half"), USER_LINE],
    uuid: uuidsOf("half"),
    start: refuseSwap,
    pipeTimeoutMs: BUDGET_MS,
    timer,
  });
  let outcome: unknown;
  const running = scene.control
    .execute({ id: "ctrl-half", kind: "pipeSetModel", model: SAME_HARNESS_MODEL })
    .then((result) => {
      outcome = result;
    });
  timer.advance(HALF_BUDGET_MS - 1);
  await settled();
  expect(outcome).toBeUndefined();
  timer.advance(1);
  await running;
  expect(outcome).toMatchObject({
    ok: false,
    errorKind: "refused",
    reason: expect.stringContaining(`did not end within ${HALF_BUDGET_MS} ms, so set_model was not sent`),
  });
  expect(scene.openTurn.isTurnOpen()).toBe(true);
  expect(hasLineWith(scene.first.stdinLines, SET_MODEL_ID_PREFIX)).toBe(false);
  await scene.finish(scene.first);
});

test("a set_model whose write failed fails at once, the clock not moved at all", async () => {
  const first = makeFakeChild(FIRST_PID, { failOn: "set_model" });
  const scene = await createLocalScene({
    callerLines: [initLine("init-broken")],
    uuid: uuidsOf("broken"),
    start: refuseSwap,
    first,
    timer: manualPipeTimer(),
  });
  expect(
    await scene.control.execute({ id: "ctrl-broken", kind: "pipeSetModel", model: SAME_HARNESS_MODEL }),
  ).toMatchObject({ ok: false, errorKind: "uncertain", reason: expect.stringContaining("failed part way") });
  await scene.finish(first);
});

test("a set_model still waiting for its turn when time runs out is never written, and the model is unchanged", async () => {
  const timer = manualPipeTimer();
  // The program reads none of Desktop's next line until released, so nothing put in after it can be written.
  const first = makeFakeChild(FIRST_PID, { holdOn: "unread" });
  const scene = await createLocalScene({
    callerLines: [initLine("init-wait")],
    uuid: uuidsOf("wait"),
    start: refuseSwap,
    first,
    pipeTimeoutMs: BUDGET_MS,
    timer,
  });
  scene.callerSays(`${JSON.stringify({ type: "keep_alive", note: "unread" })}\n`);
  await until(
    () => first.attempted.some((text) => text.includes("unread")),
    "Desktop's line went to the program",
  );
  const running = scene.control.execute({ id: "ctrl-wait", kind: "pipeSetModel", model: SAME_HARNESS_MODEL });
  await settled();
  timer.advance(BUDGET_MS);
  expect(await running).toMatchObject({
    ok: false,
    errorKind: "transport",
    reason: expect.stringContaining("not sent and the model is unchanged"),
  });

  first.release();
  scene.callerSays(`${JSON.stringify({ type: "keep_alive", note: "after" })}\n`);
  await until(() => hasLineWith(first.stdinLines, "after"), "Desktop's next line reached the program");
  expect(first.attempted.some((text) => text.includes(SET_MODEL_ID_PREFIX))).toBe(false);
  await scene.finish(first);
});

test("a set_model being written when time runs out is reported as a switch that may still take effect", async () => {
  const timer = manualPipeTimer();
  const first = makeFakeChild(FIRST_PID, { holdOn: "set_model" });
  const scene = await createLocalScene({
    callerLines: [initLine("init-slow")],
    uuid: uuidsOf("slow"),
    start: refuseSwap,
    first,
    pipeTimeoutMs: BUDGET_MS,
    timer,
  });
  const running = scene.control.execute({ id: "ctrl-slow", kind: "pipeSetModel", model: SAME_HARNESS_MODEL });
  await until(
    () => first.attempted.some((text) => text.includes(SET_MODEL_ID_PREFIX)),
    "set_model's write began",
  );
  timer.advance(BUDGET_MS);
  expect(await running).toMatchObject({
    ok: false,
    errorKind: "uncertain",
    reason: expect.stringContaining("may still take effect"),
  });
  first.release();
  await until(() => hasLineWith(first.stdinLines, SET_MODEL_ID_PREFIX), "set_model landed");
  await scene.finish(first);
});
