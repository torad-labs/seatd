import { expect, test } from "bun:test";
import { manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { settled } from "./_acp-background-turn-world.ts";
import {
  assistantStopReasons,
  assistantTexts,
  emitPlannerReply,
  emitText,
  endTurnFrameCount,
  startHeldPollReply,
  waitQuiet,
} from "./_acp-end-turn-helpers.ts";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import { endTurnFrameViolations } from "./_acp-session-end-turn-checks.ts";
import { createSteerableAgy, startTurn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * Regression tests for Stop and `set_message_waiting` ordering during async turn finalization,
 * and chunk-independent / trailing-whitespace-safe mid-turn reply boundaries.
 */

const END_TURN: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const CANCELLED: AgentAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const SETTLE_WAIT_MS = 50;
const LONG_IDLE_CHECK_MS = 500_000;

function statesOf(frames: readonly JsonRecord[]): readonly (string | undefined)[] {
  return frames
    .filter((line) => line.type === "system" && line.subtype === "session_state_changed")
    .map((line) => stringField(line, "state"));
}

test("Stop during a held final poll preserves only text from before Stop, whichever side of release agy answers", async () => {
  for (const answer of ["before release", "after release"]) {
    const world = await startHeldPollReply();
    emitPlannerReply(world.wakeup, "Suite started.");
    await world.wakeup.pollStarted;
    emitText(world.agy, "Pre-stop progress.");
    world.stdin.push(controlLine("stop-1", { subtype: "interrupt" }));
    await waitUntil(() => findControlReply(world.harness.emitted, "stop-1") !== undefined, "stop ok");
    emitText(world.agy, "Post-stop suppressed.");
    if (answer === "before release") {
      world.firstPrompt.resolve(CANCELLED);
    }
    await waitQuiet(world.harness, world.agy);
    world.wakeup.releasePoll();
    await waitUntil(
      () => world.harness.emitted.filter((line) => line.type === "result").length === 2,
      `turn and cancelled self-turn results, answer ${answer}`,
    );
    if (answer === "after release") {
      emitText(world.agy, "Post-release still cancelling.");
      await waitQuiet(world.harness, world.agy);
      world.firstPrompt.resolve(CANCELLED);
    }
    world.stdin.end();
    await world.running;

    expect(assistantTexts(world.harness.emitted), answer).toEqual(["Suite started.", "Pre-stop progress."]);
    const transcript = JSON.stringify(world.harness.transcriptLines);
    expect(transcript, answer).toContain("Pre-stop progress.");
    expect(transcript, answer).not.toContain("Post-stop suppressed.");
    expect(transcript, answer).not.toContain("Post-release still cancelling.");
    expect(statesOf(world.harness.emitted), answer).toEqual(["running", "idle", "running", "idle"]);
    expect(endTurnFrameViolations(world.harness.emitted), answer).toEqual([]);
  }
});

test("a buffered thought ends cleanly whether waiting input or agy's held answer reaches the final poll first", async () => {
  for (const [label, text] of [
    ["waiting", "Thinking."],
    ["answered", "Reflecting."],
  ] as const) {
    const world = await startHeldPollReply();
    emitPlannerReply(world.wakeup, "Suite started.");
    await world.wakeup.pollStarted;
    world.agy.emit(updateOf({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } }));
    if (label === "waiting") {
      world.stdin.push(controlLine("wait-1", { subtype: "set_message_waiting", waiting: true }));
      await waitUntil(() => findControlReply(world.harness.emitted, "wait-1") !== undefined, "waiting ok");
    } else {
      world.firstPrompt.resolve(END_TURN);
    }
    await waitQuiet(world.harness, world.agy);
    world.wakeup.releasePoll();
    const { emitted } = world.harness;
    await waitUntil(() => emitted.filter((line) => line.type === "result").length === 2, label);
    world.turnTimer.advance(LONG_IDLE_CHECK_MS);
    if (label === "waiting") {
      world.firstPrompt.resolve(END_TURN);
    }
    world.stdin.end();
    await world.running;
    expect(statesOf(emitted), label).toEqual(["running", "idle", "running", "idle"]);
    expect(
      emitted.filter((line) => line.type === "result"),
      label,
    ).toHaveLength(2);
    expect(endTurnFrameViolations(emitted), label).toEqual([]);
  }
});

test("only the last reply ends the turn, across chunk splits and trailing whitespace", async () => {
  const streams = [
    { name: "split second reply", tail: "", chunks: ["Sec", "ond reply."] },
    { name: "trailing spaces", tail: "  ", chunks: ["Second reply."] },
  ];
  for (const { name, tail, chunks } of streams) {
    const firstPrompt = Promise.withResolvers<AgentAnswer>();
    const agy = createSteerableAgy(firstPrompt, () => END_TURN);
    const turnTimer = manualPipeTimer();
    const world = await startTurn(agy, {
      firstPrompt,
      replySettleMs: SETTLE_WAIT_MS,
      turnTimer,
    });

    if (tail !== "") {
      emitText(agy, tail);
      await settled(world);
    }
    emitPlannerReply(world.wakeup, "Suite started.");
    await settled(world);
    for (const chunk of chunks) {
      emitText(agy, chunk);
    }
    await settled(world);
    emitPlannerReply(world.wakeup, "Second reply.");
    await settled(world);
    const endTurnsWhileSettling = endTurnFrameCount(world.harness.emitted);
    turnTimer.advance(SETTLE_WAIT_MS);
    await waitUntil(() => world.harness.emitted.some((line) => line.type === "result"), name);
    firstPrompt.resolve(END_TURN);
    world.stdin.end();
    await world.running;

    expect(endTurnsWhileSettling, name).toBe(0);
    expect(assistantTexts(world.harness.emitted), name).toEqual([`Suite started.${tail}`, "Second reply."]);
    expect(assistantStopReasons(world.harness.emitted), name).toEqual(["pause_turn", "end_turn"]);
    expect(endTurnFrameViolations(world.harness.emitted), name).toEqual([]);
  }
});
