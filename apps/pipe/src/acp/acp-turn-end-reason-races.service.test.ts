import { expect, test } from "bun:test";
import { manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { settled } from "./_acp-background-turn-world.ts";
import {
  assistantTexts,
  emitPlannerReply,
  emitText,
  startHeldPollReply,
  waitQuiet,
} from "./_acp-end-turn-helpers.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { createFakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { endTurnFrameViolations } from "./_acp-session-end-turn-checks.ts";
import { promptsOf } from "./_acp-steer-read-scene.ts";
import { createSteerableAgy, readStepOf, startTurn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Regression tests for post-turn event ordering during async finalization (held prompt answer, agent exit,
 * owed reply tail) and clipped or whitespace-differing late chunks.
 */

const END_TURN: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const SETTLE_WAIT_MS = 50;
const POST_TURN_IDLE_MS = 15;
const LONG_IDLE_CHECK_MS = 500_000;

function statesOf(frames: readonly JsonRecord[]): readonly (string | undefined)[] {
  return frames
    .filter((line) => line.type === "system" && line.subtype === "session_state_changed")
    .map((line) => stringField(line, "state"));
}

test("buffered driver thought followed by held-prompt resolution closes cleanly instead of staying running", async () => {
  const world = await startHeldPollReply();
  emitPlannerReply(world.wakeup, "Suite started.");
  await world.wakeup.pollStarted;

  world.agy.emit(
    updateOf({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Reflecting." } }),
  );
  world.firstPrompt.resolve(END_TURN);
  await waitQuiet(world.harness, world.agy);

  world.wakeup.releasePoll();
  await waitUntil(
    () => world.harness.emitted.filter((line) => line.type === "result").length === 2,
    "both results",
  );
  world.turnTimer.advance(LONG_IDLE_CHECK_MS);
  world.stdin.end();
  await world.running;

  expect(statesOf(world.harness.emitted)).toEqual(["running", "idle", "running", "idle"]);
  expect(endTurnFrameViolations(world.harness.emitted)).toEqual([]);
});

test("buffered owed text tail followed by held-prompt resolution is not drawn twice", async () => {
  const world = await startHeldPollReply("Suite ");
  emitPlannerReply(world.wakeup, "Suite started.");
  await world.wakeup.pollStarted;

  emitText(world.agy, "started.");
  world.firstPrompt.resolve(END_TURN);
  await waitQuiet(world.harness, world.agy);

  world.wakeup.releasePoll();
  await waitUntil(() => world.harness.emitted.some((line) => line.type === "result"), "turn result");
  world.turnTimer.advance(POST_TURN_IDLE_MS);
  world.stdin.end();
  await world.running;

  expect(assistantTexts(world.harness.emitted)).toEqual(["Suite started."]);
  expect(statesOf(world.harness.emitted)).toEqual(["running", "idle"]);
  expect(endTurnFrameViolations(world.harness.emitted)).toEqual([]);
});

test("agent exit during a held final poll still delivers buffered driver text before detaching", async () => {
  const world = await startHeldPollReply();
  emitPlannerReply(world.wakeup, "Suite started.");
  await world.wakeup.pollStarted;

  emitText(world.agy, "Final words before exit.");
  world.firstPrompt.resolve({ kind: "ended" });
  world.agy.closeIncoming();
  await waitQuiet(world.harness, world.agy);

  world.wakeup.releasePoll();
  await waitUntil(
    () => world.harness.emitted.filter((line) => line.type === "result").length === 2,
    "turn and exit self-turn results",
  );
  world.stdin.end();
  await world.running;

  expect(assistantTexts(world.harness.emitted)).toEqual(["Suite started.", "Final words before exit."]);
  expect(statesOf(world.harness.emitted).at(-1)).toBe("idle");
  expect(endTurnFrameViolations(world.harness.emitted)).toEqual([]);
});

test("clipped planner replies and whitespace-differing late chunks never duplicate the reply tail", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END_TURN);
  const turnTimer = manualPipeTimer();
  const world = await startTurn(agy, {
    firstPrompt,
    canSteerTurns: true,
    replySettleMs: SETTLE_WAIT_MS,
    turnTimer,
  });

  emitPlannerReply(world.wakeup, "Suite started. All passed.");
  await settled(world);
  emitText(agy, "  All passed.");
  await settled(world);
  turnTimer.advance(SETTLE_WAIT_MS);
  await waitUntil(() => world.harness.emitted.some((line) => line.type === "result"), "settled");
  firstPrompt.resolve(END_TURN);
  world.stdin.end();
  await world.running;

  expect(assistantTexts(world.harness.emitted)).toEqual(["Suite started.  All passed."]);
  expect(endTurnFrameViolations(world.harness.emitted)).toEqual([]);
});

test("clipped planner reply followed by multi-chunk untruncated driver text emits no truncation marker", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createFakeAgy((method) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      return firstPrompt.promise;
    }
    return { kind: "result", result: {} };
  });
  const wakeup = createFakeWakeupWatch();
  const turnTimer = manualPipeTimer();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    wakeupWatch: wakeup.port,
  });
  const stdin = createLineStream();
  const running = runAcpSession(
    { ...harness.deps, canSteerTurns: true, replySettleMs: SETTLE_WAIT_MS, turnTimer },
    stdin.iterable,
  );
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined, "init");
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Print report" } });
  await waitUntil(() => promptsOf(agy).length === 1, "prompt");
  wakeup.emit(readStepOf(agy, 1));
  emitPlannerReply(wakeup, "Long start.\n<truncated 12000 bytes>\nEnd.");
  await waitQuiet(harness, agy);
  emitText(agy, "Long start. ");
  emitText(agy, "full body End.");
  await waitQuiet(harness, agy);
  turnTimer.advance(SETTLE_WAIT_MS);
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"), "settled");
  firstPrompt.resolve(END_TURN);
  stdin.end();
  await running;
  expect(assistantTexts(harness.emitted)).toEqual(["Long start. full body End."]);
  expect(endTurnFrameViolations(harness.emitted)).toEqual([]);
});
