import { expect, test } from "bun:test";
import { manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { settled } from "./_acp-background-turn-world.ts";
import {
  compact,
  endTurn,
  runCommand,
  say,
  startTurn as startCompactionTurn,
} from "./_acp-compaction-world.ts";
import {
  ATTEMPT,
  agyStreams,
  agyWrites,
  BLOCKED,
  resultsOf as discardResultsOf,
  END_TURN,
  endSession,
  note,
  REPLY_THAT_STOOD,
  replyStep,
  STOOD,
  startWorld,
  TRIES_AGAIN,
} from "./_acp-discard-scene.ts";
import {
  assistantStopReasons,
  emitPlannerReply,
  emitPlanRead,
  emitText,
  endTurnFrameCount,
  replayUuids,
  startPlanModeSession,
  waitQuiet,
} from "./_acp-end-turn-helpers.ts";
import { endTurnFrameViolations } from "./_acp-session-end-turn-checks.ts";
import { promptsOf, type ReadScene, type SeenAgy, startReadScene } from "./_acp-steer-read-scene.ts";
import { createSteerableAgy, emitReply, startTurn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * Behavior tests for mid-turn `stop_reason` discipline and plan-mode prompt-read matching:
 * mid-turn flushes (steers, discarded attempts, compaction) close with `"pause_turn"` (or `"tool_use"`),
 * and an unsettled reply step never emits `"end_turn"` while the turn remains open.
 */

const SETTLE_WAIT_MS = 50;
const CHECKPOINT_STEP = 3;
const CHECKPOINT_PRE_TOKENS = 510_123;
const CHECKPOINT_FUTURE_MS = 1000;
const SELF_WAKE_STEP = 10;
const SELF_ATTEMPT_STEP = 11;
const SELF_RETRY_STEP = 12;

function hasEmittedText(frames: readonly JsonRecord[], text: string): boolean {
  return frames.some((line) => JSON.stringify(line).includes(text));
}

function firstAgy(scene: ReadScene): SeenAgy {
  const [seen] = scene.agys;
  if (seen === undefined) {
    throw new Error("expected an agy instance");
  }
  return seen;
}

function emitPlanCheckpoint(wakeup: { emit(step: WakeupTranscriptStep): void }): void {
  wakeup.emit({
    kind: "checkpoint",
    stepIndex: CHECKPOINT_STEP,
    summary: "Summary of connector discussion.",
    isTruncated: false,
    preTokens: CHECKPOINT_PRE_TOKENS,
    createdAtMs: Date.now() + CHECKPOINT_FUTURE_MS,
  });
}

test("plan-mode /plan reads activate watching from scratch, gate steers, and never emit mid-turn end_turn", async () => {
  const { agy, answers, wakeup, harness, stdin, running } = await startPlanModeSession();
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Why need a merge?" } });
  await waitUntil(() => promptsOf(agy).length === 1, "first prompt");
  emitPlanRead(wakeup, agy, 1);
  await waitQuiet(harness, agy);

  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "That is wrong" } });
  await waitUntil(() => promptsOf(agy).length === 2, "steer sent to agy");
  emitText(agy, "We are not adding a connector.");
  await waitUntil(() => hasEmittedText(harness.emitted, "We are not adding a connector."), "reply drawn");
  const echoesBeforeRead = replayUuids(harness.emitted);

  emitPlannerReply(wakeup, "We are not adding a connector.");
  await waitQuiet(harness, agy);
  const endTurnsWhileUnread = endTurnFrameCount(harness.emitted);

  emitPlanRead(wakeup, agy, 2);
  await waitUntil(() => replayUuids(harness.emitted).includes("u-2"), "steer echoed");
  const endTurnsAfterSteer = endTurnFrameCount(harness.emitted);
  const reasonsAfterSteer = assistantStopReasons(harness.emitted);

  emitText(agy, "Checking before compacting.");
  await waitUntil(() => hasEmittedText(harness.emitted, "Checking before compacting."), "pre-compact text");
  emitPlanCheckpoint(wakeup);
  await waitUntil(
    () => harness.emitted.some((line) => line.type === "system" && line.subtype === "compact_boundary"),
    "compaction",
  );
  const endTurnsAfterCompact = endTurnFrameCount(harness.emitted);

  emitText(agy, "No merge needed.");
  answers[0]?.resolve(END_TURN);
  answers[1]?.resolve(END_TURN);
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"), "turn result");
  stdin.end();
  await running;

  expect(echoesBeforeRead).toEqual(["u-1"]);
  expect([endTurnsWhileUnread, endTurnsAfterSteer, endTurnsAfterCompact]).toEqual([0, 0, 0]);
  expect(reasonsAfterSteer).toEqual(["pause_turn"]);
  expect(assistantStopReasons(harness.emitted)).toEqual(["pause_turn", "pause_turn", "end_turn"]);
  expect(endTurnFrameViolations(harness.emitted)).toEqual([]);
});

test("a pending reply waiting on replySettleMs never emits stop_reason end_turn before the turn actually ends", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END_TURN);
  const turnTimer = manualPipeTimer();
  const world = await startTurn(agy, {
    firstPrompt,
    canSteerTurns: true,
    replySettleMs: SETTLE_WAIT_MS,
    turnTimer,
  });

  await emitReply(world, "Background task started.");
  await settled(world);
  const endTurnsWhileSettling = endTurnFrameCount(world.harness.emitted);

  turnTimer.advance(SETTLE_WAIT_MS);
  await waitUntil(() => world.harness.emitted.some((line) => line.type === "result"), "settled result");
  firstPrompt.resolve(END_TURN);
  world.stdin.end();
  await world.running;

  expect(endTurnsWhileSettling).toBe(0);
  expect(assistantStopReasons(world.harness.emitted)).toEqual(["end_turn"]);
  expect(endTurnFrameViolations(world.harness.emitted)).toEqual([]);
});

test("discarded attempts in user turns and self-turns flush with pause_turn instead of end_turn", async () => {
  const world = await startWorld();
  await agyStreams(world, "agent_message_chunk", ATTEMPT);
  agyWrites(world, [BLOCKED, TRIES_AGAIN]);
  await settled(world);
  const endTurnsAfterDiscard = endTurnFrameCount(world.harness.emitted);

  await agyStreams(world, "agent_message_chunk", STOOD);
  agyWrites(world, [REPLY_THAT_STOOD]);
  await waitUntil(() => discardResultsOf(world).length === 1, "first turn result");

  const selfWake = wireObject([
    ["step_index", SELF_WAKE_STEP],
    ["source", "SYSTEM"],
    ["type", "SYSTEM_MESSAGE"],
    ["status", "DONE"],
    [
      "content",
      "<SYSTEM_MESSAGE>\n[Message] sender=agy-sess-1/task-5 priority=MESSAGE_PRIORITY_HIGH " +
        'content=Task id "agy-sess-1/task-5" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>',
    ],
  ]);
  const selfBlocked = replyStep(SELF_ATTEMPT_STEP, "ERROR", [
    ["error", "response was blocked by content safety filters"],
    ["content", ATTEMPT],
  ]);
  const selfRetry = note(SELF_RETRY_STEP, "A response attempt was discarded.\nRetries remaining: 3");

  agyWrites(world, [selfWake]);
  await agyStreams(world, "agent_message_chunk", ATTEMPT);
  agyWrites(world, [selfBlocked, selfRetry]);
  await settled(world);
  const reasonsDuringSelfRetry = assistantStopReasons(world.harness.emitted);

  await agyStreams(world, "agent_message_chunk", "Recovered.");
  world.firstPrompt.resolve(END_TURN);
  await waitUntil(() => discardResultsOf(world).length === 2, "self-turn result");
  await endSession(world);

  expect(endTurnsAfterDiscard).toBe(0);
  expect(reasonsDuringSelfRetry).toEqual(["pause_turn", "end_turn", "pause_turn"]);
  expect(endTurnFrameViolations(world.harness.emitted)).toEqual([]);
});

test("mid-turn compaction closes open text with pause_turn instead of end_turn", async () => {
  const world = await startCompactionTurn();
  await say(world, "Reading files before compacting.");
  compact(world);
  await waitUntil(
    () => world.harness.emitted.some((line) => line.type === "system" && line.subtype === "compact_boundary"),
    "text compaction boundary",
  );
  const reasonsAfterCompact = assistantStopReasons(world.harness.emitted);
  const endTurnsAfterCompact = endTurnFrameCount(world.harness.emitted);

  await say(world, "Done after compaction.");
  await endTurn(world);

  expect(endTurnsAfterCompact).toBe(0);
  expect(reasonsAfterCompact).toEqual(["pause_turn"]);
  expect(assistantStopReasons(world.harness.emitted)).toEqual(["pause_turn", "end_turn"]);
  expect(endTurnFrameViolations(world.harness.emitted)).toEqual([]);
});

test("mid-turn compaction closes open tool_use with tool_use", async () => {
  const world = await startCompactionTurn();
  await runCommand(world, "cmd-1");
  compact(world);
  await waitUntil(
    () => world.harness.emitted.some((line) => line.type === "system" && line.subtype === "compact_boundary"),
    "tool compaction boundary",
  );
  const reasonsAfterCompact = assistantStopReasons(world.harness.emitted);

  await say(world, "Done after compaction.");
  await endTurn(world);

  expect(reasonsAfterCompact).toEqual(["tool_use"]);
  expect(assistantStopReasons(world.harness.emitted)).toEqual(["tool_use", "end_turn"]);
  expect(endTurnFrameViolations(world.harness.emitted)).toEqual([]);
});

test("a mid-turn steer read while agy streams thinking/text commits the open block with pause_turn", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Check the logs" });
  const seen = firstAgy(scene);
  scene.send("u-2", "Focus on auth");
  await waitUntil(() => promptsOf(seen.agy).length === 2, "steer given");
  emitText(seen.agy, "Inspecting daemon logs.");
  await waitUntil(() => hasEmittedText(scene.harness.emitted, "Inspecting daemon logs."), "text drawn");
  scene.read(0, 2);
  await scene.quiet();
  const endTurnsBeforeFinish = endTurnFrameCount(scene.harness.emitted);
  const reasonsBeforeFinish = assistantStopReasons(scene.harness.emitted);

  emitText(seen.agy, "Auth looks fine.");
  seen.finish(2, END_TURN);
  await waitUntil(() => scene.harness.emitted.some((line) => line.type === "result"), "final result");
  await scene.end();

  expect(endTurnsBeforeFinish).toBe(0);
  expect(reasonsBeforeFinish).toEqual(["pause_turn"]);
  expect(assistantStopReasons(scene.harness.emitted)).toEqual(["pause_turn", "end_turn"]);
  expect(endTurnFrameViolations(scene.harness.emitted)).toEqual([]);
});
