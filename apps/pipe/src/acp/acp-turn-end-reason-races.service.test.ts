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
import { endTurnFrameViolations } from "./_acp-session-end-turn-checks.ts";
import { createSteerableAgy, startTurn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * Regression tests for post-turn event ordering during async finalization (held prompt answer, agent exit,
 * owed reply tail) and clipped or whitespace-differing late chunks.
 */

const END_TURN: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const SETTLE_WAIT_MS = 50;
const POST_TURN_IDLE_MS = 15;

function statesOf(frames: readonly JsonRecord[]): readonly (string | undefined)[] {
  return frames
    .filter((line) => line.type === "system" && line.subtype === "session_state_changed")
    .map((line) => stringField(line, "state"));
}

test("a held final poll suppresses an owed tail but delivers new words before detaching a lost agent", async () => {
  const rows = [
    ["held prompt answered", "Suite ", "started.", ["Suite started."], ["running", "idle"]],
    [
      "agent exits",
      "Suite started.",
      "Final words before exit.",
      ["Suite started.", "Final words before exit."],
      ["running", "idle", "running", "idle"],
    ],
  ] as const;
  for (const [label, initial, buffered, texts, states] of rows) {
    const world = await startHeldPollReply(initial);
    emitPlannerReply(world.wakeup, "Suite started.");
    await world.wakeup.pollStarted;
    emitText(world.agy, buffered);
    if (label === "agent exits") {
      world.firstPrompt.resolve({ kind: "ended" });
      world.agy.closeIncoming();
    } else {
      world.firstPrompt.resolve(END_TURN);
    }
    await waitQuiet(world.harness, world.agy);
    world.wakeup.releasePoll();
    await waitUntil(
      () => world.harness.emitted.filter((line) => line.type === "result").length === texts.length,
      label,
    );
    if (label === "held prompt answered") {
      world.turnTimer.advance(POST_TURN_IDLE_MS);
    }
    world.stdin.end();
    await world.running;
    expect(assistantTexts(world.harness.emitted), label).toEqual(texts);
    expect(statesOf(world.harness.emitted), label).toEqual(states);
    expect(endTurnFrameViolations(world.harness.emitted), label).toEqual([]);
  }
});

test("a clipped planner reply or a whitespace-differing late chunk never repeats the reply's tail or draws a truncation marker", async () => {
  for (const [planned, chunks, drawn] of [
    ["Suite started. All passed.", ["  All passed."], "Suite started.  All passed."],
    [
      "Suite started. Long start.\n<truncated 12000 bytes>\nEnd.",
      [" Long start. ", "full body End."],
      "Suite started. Long start. full body End.",
    ],
  ] as const) {
    const firstPrompt = Promise.withResolvers<AgentAnswer>();
    const agy = createSteerableAgy(firstPrompt, () => END_TURN);
    const turnTimer = manualPipeTimer();
    const world = await startTurn(agy, { firstPrompt, replySettleMs: SETTLE_WAIT_MS, turnTimer });
    emitPlannerReply(world.wakeup, planned);
    await settled(world);
    for (const chunk of chunks) {
      emitText(agy, chunk);
    }
    await settled(world);
    turnTimer.advance(SETTLE_WAIT_MS);
    await waitUntil(() => world.harness.emitted.some((line) => line.type === "result"), "settled");
    firstPrompt.resolve(END_TURN);
    world.stdin.end();
    await world.running;

    expect(assistantTexts(world.harness.emitted), planned).toEqual([drawn]);
    expect(endTurnFrameViolations(world.harness.emitted), planned).toEqual([]);
  }
});
