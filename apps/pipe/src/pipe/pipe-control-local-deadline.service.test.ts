import { expect, test } from "bun:test";
import { manualPipeTimer } from "./_manual-pipe-timer.ts";
import { makeFakeChild } from "./_pipe-fake-child.ts";
import {
  createLocalScene,
  FIRST_PID,
  hasLineWith,
  initLine,
  OTHER_HARNESS_MODEL,
  refuseSwap,
  SAME_HARNESS_MODEL,
  SET_MODEL_ID_PREFIX,
  USER_LINE,
  uuidsOf,
} from "./_pipe-local-control-scene.ts";
import { until } from "./_pipe-scene.ts";
import type { ChangeQuestion } from "./pipe-switch-consent.policy.ts";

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

test("at the same deadline only a write already under way can land after the program unblocks", async () => {
  for (const [phase, holdOn, started, kind, reason] of [
    ["queued behind Desktop", "unread", false, "transport", "not sent and the model is unchanged"],
    ["writing to program", "set_model", true, "uncertain", "may still take effect"],
  ] as const) {
    const timer = manualPipeTimer();
    const first = makeFakeChild(FIRST_PID, { holdOn });
    const scene = await createLocalScene({
      callerLines: [initLine("init")],
      uuid: uuidsOf("switch"),
      start: refuseSwap,
      first,
      pipeTimeoutMs: BUDGET_MS,
      timer,
    });
    scene.callerSays(`${JSON.stringify({ type: "keep_alive", note: "unread" })}\n`);
    await until(() => hasLineWith(first.attempted, "unread"), "Desktop's line went to the program");
    const pending = scene.control.execute({ id: "ctrl", kind: "pipeSetModel", model: SAME_HARNESS_MODEL });
    await settled();
    expect(hasLineWith(first.attempted, SET_MODEL_ID_PREFIX), phase).toBe(started);
    timer.advance(BUDGET_MS);
    expect(await pending, phase).toMatchObject({
      id: "ctrl",
      ok: false,
      errorKind: kind,
      reason: expect.stringContaining(reason),
    });
    first.release();
    scene.callerSays(`${JSON.stringify({ type: "keep_alive", note: "after" })}\n`);
    await until(() => hasLineWith(first.stdinLines, "after"), "Desktop's next line reached the program");
    expect(hasLineWith(first.attempted, SET_MODEL_ID_PREFIX), phase).toBe(started);
    expect(hasLineWith(first.stdinLines, SET_MODEL_ID_PREFIX), phase).toBe(started);
    await scene.finish(first);
  }
});

test("a set_model held for what the program still runs says so when its time is up, and whether the person is asked", async () => {
  const waits = "still runs to end: bun run dev";
  for (const [isPicked, says] of [
    [true, `${waits}. The person is asked in the session`],
    [false, `${waits}; the switch may still take effect`],
  ] as const) {
    const timer = manualPipeTimer();
    const cards: string[] = [];
    const scene = await createLocalScene({
      callerLines: [initLine("init-held")],
      uuid: uuidsOf("held"),
      start: refuseSwap,
      pipeTimeoutMs: BUDGET_MS,
      timer,
      work: {
        running: () => new Map([["bg-1", "bun run dev"]]),
        ask: ({ question }: ChangeQuestion): (() => void) => {
          cards.push(question);
          return (): void => undefined;
        },
        isUnpicked: () => !isPicked,
        onChanged: (): void => undefined,
      },
    });
    const pending = scene.control.execute({ id: "ctrl", kind: "pipeSetModel", model: OTHER_HARNESS_MODEL });
    await settled();
    expect(cards).toHaveLength(Number(isPicked));
    timer.advance(BUDGET_MS);
    expect(await pending).toMatchObject({
      ok: false,
      errorKind: "uncertain",
      reason: expect.stringContaining(says),
    });
    await scene.finish(scene.first);
  }
});
