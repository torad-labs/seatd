import { expect, test } from "bun:test";
import { manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { settled } from "./_acp-background-turn-world.ts";
import {
  assistantStopReasons,
  assistantTexts,
  emitPlannerReply,
  emitText,
  startHeldPollReply,
  waitQuiet,
} from "./_acp-end-turn-helpers.ts";
import { controlLine, findControlReply, updateEnvelope } from "./_acp-fake.ts";
import { endTurnFrameViolations } from "./_acp-session-end-turn-checks.ts";
import { createSteerableAgy, startTurn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * Regression tests for Stop and `set_message_waiting` ordering during async turn finalization,
 * and chunk-independent / trailing-whitespace-safe mid-turn reply boundaries.
 */

const END_TURN: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const CANCELLED: AcpAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const SETTLE_WAIT_MS = 50;
const LONG_IDLE_CHECK_MS = 500_000;

function statesOf(frames: readonly JsonRecord[]): readonly (string | undefined)[] {
  return frames
    .filter((line) => line.type === "system" && line.subtype === "session_state_changed")
    .map((line) => stringField(line, "state"));
}

test("Stop during a held final poll preserves pre-Stop ACP text and suppresses post-Stop chunks", async () => {
  const world = await startHeldPollReply();
  emitPlannerReply(world.wakeup, "Suite started.");
  await world.wakeup.pollStarted;

  emitText(world.agy, "Pre-stop progress.");
  world.stdin.push(controlLine("stop-1", { subtype: "interrupt" }));
  await waitUntil(() => findControlReply(world.harness.emitted, "stop-1") !== undefined, "stop ok");
  emitText(world.agy, "Post-stop suppressed.");
  world.firstPrompt.resolve(CANCELLED);
  await waitQuiet(world.harness, world.agy);

  world.wakeup.releasePoll();
  await waitUntil(
    () => world.harness.emitted.filter((line) => line.type === "result").length === 2,
    "turn and cancelled self-turn results",
  );
  world.stdin.end();
  await world.running;

  expect(assistantTexts(world.harness.emitted)).toEqual(["Suite started.", "Pre-stop progress."]);
  expect(JSON.stringify(world.harness.transcriptLines)).toContain("Pre-stop progress.");
  expect(JSON.stringify(world.harness.transcriptLines)).not.toContain("Post-stop suppressed.");
  expect(statesOf(world.harness.emitted)).toEqual(["running", "idle", "running", "idle"]);
  expect(endTurnFrameViolations(world.harness.emitted)).toEqual([]);
});

test("a question agy asks during a held final poll shows that what it says next is new, though the reply's end is owed and begins the same", async () => {
  const world = await startHeldPollReply("");
  emitPlannerReply(world.wakeup, "Suite started.");
  await world.wakeup.pollStarted;

  const toolCall = { toolCallId: "ask-1", title: "run_command", kind: "execute" };
  const options = [{ optionId: "allow", kind: "allow_once", name: "Allow" }];
  const method = "session/request_permission";
  world.agy.emit({ jsonrpc: "2.0", id: 41, method, params: { toolCall, options } });
  emitText(world.agy, "Suite ");
  world.firstPrompt.resolve(END_TURN);
  await waitQuiet(world.harness, world.agy);

  world.wakeup.releasePoll();
  await waitUntil(() => assistantTexts(world.harness.emitted).length === 2, "the new words drawn");
  world.stdin.end();
  await world.running;

  expect(assistantTexts(world.harness.emitted)).toEqual(["Suite started.", "Suite "]);
});

test("Stop during a held final poll preserves pre-Stop text even while cancellingPrompt stays active past release", async () => {
  const world = await startHeldPollReply();
  emitPlannerReply(world.wakeup, "Suite started.");
  await world.wakeup.pollStarted;

  emitText(world.agy, "Pre-stop still cancelling.");
  world.stdin.push(controlLine("stop-1", { subtype: "interrupt" }));
  await waitUntil(() => findControlReply(world.harness.emitted, "stop-1") !== undefined, "stop ok");
  emitText(world.agy, "Post-stop while cancelling.");
  await waitQuiet(world.harness, world.agy);

  world.wakeup.releasePoll();
  await waitUntil(
    () => world.harness.emitted.filter((line) => line.type === "result").length === 2,
    "turn and cancelled self-turn results",
  );
  emitText(world.agy, "Post-release still cancelling.");
  await waitQuiet(world.harness, world.agy);
  world.firstPrompt.resolve(CANCELLED);
  world.stdin.end();
  await world.running;

  expect(assistantTexts(world.harness.emitted)).toEqual(["Suite started.", "Pre-stop still cancelling."]);
  expect(JSON.stringify(world.harness.transcriptLines)).toContain("Pre-stop still cancelling.");
  expect(JSON.stringify(world.harness.transcriptLines)).not.toContain("Post-stop while cancelling.");
  expect(JSON.stringify(world.harness.transcriptLines)).not.toContain("Post-release still cancelling.");
  expect(statesOf(world.harness.emitted)).toEqual(["running", "idle", "running", "idle"]);
  expect(endTurnFrameViolations(world.harness.emitted)).toEqual([]);
});

test("set_message_waiting true during a held final poll closes a buffered thought self-turn cleanly", async () => {
  const world = await startHeldPollReply();
  emitPlannerReply(world.wakeup, "Suite started.");
  await world.wakeup.pollStarted;

  world.agy.emit(
    updateEnvelope({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking." } }),
  );
  world.stdin.push(controlLine("wait-1", { subtype: "set_message_waiting", waiting: true }));
  await waitUntil(() => findControlReply(world.harness.emitted, "wait-1") !== undefined, "waiting ok");
  await waitQuiet(world.harness, world.agy);

  world.wakeup.releasePoll();
  await waitUntil(
    () => world.harness.emitted.filter((line) => line.type === "result").length === 2,
    "turn and closed thought self-turn results",
  );
  world.turnTimer.advance(LONG_IDLE_CHECK_MS);
  world.firstPrompt.resolve(END_TURN);
  world.stdin.end();
  await world.running;

  expect(statesOf(world.harness.emitted)).toEqual(["running", "idle", "running", "idle"]);
  expect(endTurnFrameViolations(world.harness.emitted)).toEqual([]);
});

test("a second reply arriving in two chunks keeps the same end_turn stop_reason as a single chunk", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END_TURN);
  const turnTimer = manualPipeTimer();
  const world = await startTurn(agy, {
    firstPrompt,
    canSteerTurns: true,
    replySettleMs: SETTLE_WAIT_MS,
    turnTimer,
  });

  emitPlannerReply(world.wakeup, "Suite started.");
  await settled(world);
  emitText(agy, "Sec");
  emitText(agy, "ond reply.");
  await settled(world);
  emitPlannerReply(world.wakeup, "Second reply.");
  await settled(world);
  turnTimer.advance(SETTLE_WAIT_MS);
  await waitUntil(() => world.harness.emitted.some((line) => line.type === "result"), "settled");
  firstPrompt.resolve(END_TURN);
  world.stdin.end();
  await world.running;

  expect(assistantTexts(world.harness.emitted)).toEqual(["Suite started.", "Second reply."]);
  expect(assistantStopReasons(world.harness.emitted)).toEqual(["pause_turn", "end_turn"]);
  expect(endTurnFrameViolations(world.harness.emitted)).toEqual([]);
});

test("trailing whitespace on the first streamed reply still separates a subsequent reply", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END_TURN);
  const turnTimer = manualPipeTimer();
  const world = await startTurn(agy, {
    firstPrompt,
    canSteerTurns: true,
    replySettleMs: SETTLE_WAIT_MS,
    turnTimer,
  });

  emitText(agy, "  ");
  await settled(world);
  emitPlannerReply(world.wakeup, "Suite started.");
  await settled(world);
  emitText(agy, "Second reply.");
  await settled(world);
  emitPlannerReply(world.wakeup, "Second reply.");
  await settled(world);
  turnTimer.advance(SETTLE_WAIT_MS);
  await waitUntil(() => world.harness.emitted.some((line) => line.type === "result"), "settled");
  firstPrompt.resolve(END_TURN);
  world.stdin.end();
  await world.running;

  expect(assistantTexts(world.harness.emitted)).toEqual(["Suite started.  ", "Second reply."]);
  expect(assistantStopReasons(world.harness.emitted)).toEqual(["pause_turn", "end_turn"]);
  expect(endTurnFrameViolations(world.harness.emitted)).toEqual([]);
});
