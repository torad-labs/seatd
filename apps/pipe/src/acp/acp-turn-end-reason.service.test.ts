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
import { type FakeAgy, updateEnvelope } from "./_acp-fake.ts";
import { endTurnFrameViolations } from "./_acp-session-end-turn-checks.ts";
import {
  promptsOf,
  promptTextOf,
  type ReadScene,
  type SeenAgy,
  startReadScene,
} from "./_acp-steer-read-scene.ts";
import { echoesOf } from "./_acp-steer-read-shown.ts";
import { createSteerableAgy, emitReply, startTurn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * Behavior tests for mid-turn `stop_reason` discipline and plan-mode prompt-read matching:
 * Claude Desktop's renderer flips `pendingTurn.endTurnSeen` on any `assistant` or `message_delta` carrying
 * `stop_reason: "end_turn"` while `LocalSessionManager` keeps `isRunning = true` until `{ type: "result" }`.
 * Mid-turn flushes (steers, discarded attempts, compaction) must close with `"pause_turn"` (or `"tool_use"`),
 * and an unsettled reply step must never emit `"end_turn"` while the turn remains open.
 */

const READ_NOTE =
  "<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-19T17:27:22-06:00.\n</ADDITIONAL_METADATA>";
const SETTLE_WAIT_MS = 50;
const CHECKPOINT_STEP = 3;
const CHECKPOINT_PRE_TOKENS = 510_123;
const CHECKPOINT_FUTURE_MS = 1000;
const SELF_WAKE_STEP = 10;
const SELF_ATTEMPT_STEP = 11;
const SELF_RETRY_STEP = 12;

function assistantStopReasons(frames: readonly JsonRecord[]): readonly (string | undefined)[] {
  return frames
    .filter((line) => line.type === "assistant" && (line.parent_tool_use_id ?? null) === null)
    .map((line) => stringField(recordField(line, "message"), "stop_reason"));
}

function endTurnFrameCount(frames: readonly JsonRecord[]): number {
  return frames.filter((line) => {
    if ((line.parent_tool_use_id ?? null) !== null) {
      return false;
    }
    if (line.type === "assistant") {
      return stringField(recordField(line, "message"), "stop_reason") === "end_turn";
    }
    if (line.type === "stream_event") {
      const event = recordField(line, "event");
      return (
        stringField(event, "type") === "message_delta" &&
        stringField(recordField(event, "delta"), "stop_reason") === "end_turn"
      );
    }
    return false;
  }).length;
}

function hasEmittedText(frames: readonly JsonRecord[], text: string): boolean {
  return frames.some((line) => JSON.stringify(line).includes(text));
}

function emitText(agy: FakeAgy, text: string): void {
  agy.emit(updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }));
}

function emitPlanRead(scene: ReadScene, seen: SeenAgy, nth: number): void {
  scene.step({
    kind: "user_input",
    content: `<USER_REQUEST>\n/plan ${promptTextOf(seen.agy, nth)}\n</USER_REQUEST>\n${READ_NOTE}`,
  });
}

function firstAgy(scene: ReadScene): SeenAgy {
  const [seen] = scene.agys;
  if (seen === undefined) {
    throw new Error("expected an agy instance");
  }
  return seen;
}

test("plan-mode /plan reads gate steers, and an unread-steer reply + compaction never emit mid-turn end_turn", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Why does adding a connector need a merge?" });
  const seen = firstAgy(scene);
  emitPlanRead(scene, seen, 1);
  await scene.quiet();

  scene.send("u-2", "That is wrong");
  await waitUntil(() => promptsOf(seen.agy).length === 2, "steer sent to agy");
  emitText(seen.agy, "We are not adding a connector.");
  await scene.quiet();
  const echoesBeforeRead = echoesOf(scene);

  scene.step({
    kind: "planner",
    thinking: "",
    content: "We are not adding a connector.",
    toolCalls: [],
    usage: undefined,
  });
  await scene.quiet();
  const endTurnsWhileUnread = endTurnFrameCount(scene.harness.emitted);

  emitPlanRead(scene, seen, 2);
  await scene.quiet();
  const endTurnsAfterSteer = endTurnFrameCount(scene.harness.emitted);
  const reasonsAfterSteer = assistantStopReasons(scene.harness.emitted);

  emitText(seen.agy, "Checking before compacting.");
  await scene.quiet();
  scene.step({
    kind: "checkpoint",
    stepIndex: CHECKPOINT_STEP,
    summary: "Summary of connector discussion.",
    isTruncated: false,
    preTokens: CHECKPOINT_PRE_TOKENS,
    createdAtMs: Date.now() + CHECKPOINT_FUTURE_MS,
  });
  await scene.quiet();
  const endTurnsAfterCompact = endTurnFrameCount(scene.harness.emitted);

  emitText(seen.agy, "No merge needed.");
  seen.finish(2, END_TURN);
  await waitUntil(() => scene.harness.emitted.some((line) => line.type === "result"), "turn result");
  await scene.end();

  expect(echoesBeforeRead).toEqual(["u-1"]);
  expect([endTurnsWhileUnread, endTurnsAfterSteer, endTurnsAfterCompact]).toEqual([0, 0, 0]);
  expect(reasonsAfterSteer).toEqual(["pause_turn"]);
  expect(assistantStopReasons(scene.harness.emitted)).toEqual(["pause_turn", "pause_turn", "end_turn"]);
  expect(endTurnFrameViolations(scene.harness.emitted, { isEnd: true })).toEqual([]);
});

test("a pending reply waiting on replySettleMs never emits stop_reason end_turn before the turn actually ends", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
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
  expect(endTurnFrameViolations(world.harness.emitted, { isEnd: true })).toEqual([]);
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
  expect(endTurnFrameViolations(world.harness.emitted, { isEnd: true })).toEqual([]);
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
  expect(endTurnFrameViolations(world.harness.emitted, { isEnd: true })).toEqual([]);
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
  expect(endTurnFrameViolations(world.harness.emitted, { isEnd: true })).toEqual([]);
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
  expect(endTurnFrameViolations(scene.harness.emitted, { isEnd: true })).toEqual([]);
});
