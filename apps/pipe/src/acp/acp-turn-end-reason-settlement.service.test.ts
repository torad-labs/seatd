import { expect, test } from "bun:test";
import { manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { settled } from "./_acp-background-turn-world.ts";
import { assistantStopReasons, assistantTexts, READ_NOTE } from "./_acp-end-turn-helpers.ts";
import { parsedRecord } from "./_acp-fake.ts";
import { END_TURN } from "./_acp-model-answers.ts";
import { endTurnFrameViolations } from "./_acp-session-end-turn-checks.ts";
import { promptsOf, promptTextOf, startReadScene } from "./_acp-steer-read-scene.ts";
import {
  BACKGROUND_TASK,
  createSteerableAgy,
  emitReply,
  sessionStates,
  startTurn,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * Regression tests for reply-end settlement boundaries, mid-turn wakeup separation, compacted-tool + steer ordering,
 * and default-mode lost-copy protection against false plan-prefix receipts.
 */

const CANCELLED: AgentAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const SETTLE_WAIT_MS = 50;
const THREE_RESULTS = 3;

test("two planner replies separated by a wakeup stay separate and persist to JSONL", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END_TURN);
  const turnTimer = manualPipeTimer();
  const world = await startTurn(agy, {
    firstPrompt,
    replySettleMs: SETTLE_WAIT_MS,
    turnTimer,
  });

  world.wakeup.emit({
    kind: "planner",
    thinking: "",
    content: "Suite started.",
    toolCalls: [],
    usage: undefined,
  });
  await settled(world);
  world.wakeup.emit({
    kind: "wakeup_message",
    sender: BACKGROUND_TASK,
    taskId: BACKGROUND_TASK,
    status: "completed",
    summary: "All tests passed.",
  });
  await waitUntil(() => assistantTexts(world.harness.emitted).includes("Suite started."), "first flushed");
  const persistedMidTurn = world.harness.transcriptLines.some((line) => line.includes("Suite started."));

  await emitReply(world, "Tests passed.");
  firstPrompt.resolve(END_TURN);
  await waitUntil(() => world.harness.emitted.some((line) => line.type === "result"), "final result");
  world.stdin.end();
  await world.running;

  expect(persistedMidTurn).toBe(true);
  expect(assistantTexts(world.harness.emitted)).toEqual(["Suite started.", "Tests passed."]);
  expect(assistantStopReasons(world.harness.emitted)).toEqual(["pause_turn", "end_turn"]);
  expect(endTurnFrameViolations(world.harness.emitted)).toEqual([]);
  expect(sessionStates(world)).toEqual(["running", "idle"]);
});

test("a default-mode lost /plan inbox prompt never falsely confirms a replacement prompt of the suffix", async () => {
  const scene = await startReadScene(2, { uuid: "u-init", text: "Hello" });
  const [first, second] = scene.agys;
  if (first === undefined || second === undefined) {
    throw new Error("expected two agy launches");
  }
  first.finish(1, END_TURN);
  await waitUntil(() => scene.harness.emitted.some((line) => line.type === "result"), "init done");

  scene.sendLine({
    uuid: "inbox-old",
    seatdInbox: true,
    message: { role: "user", content: "/plan backup" },
  });
  await waitUntil(() => promptsOf(first.agy).length === 2, "old inbox prompt given");
  first.exit();
  await waitUntil(
    () => scene.harness.emitted.filter((line) => line.type === "result").length === 2,
    "old inbox prompt ended",
  );

  scene.sendLine({
    uuid: "inbox-new",
    seatdInbox: true,
    message: { role: "user", content: "backup" },
  });
  await waitUntil(() => promptsOf(second.agy).length === 1, "replacement prompt given");
  scene.step({
    kind: "user_input",
    content: `<USER_REQUEST>\n${promptTextOf(first.agy, 2)}\n</USER_REQUEST>\n${READ_NOTE}`,
  });
  await scene.quiet();
  second.finish(1, CANCELLED);
  await waitUntil(
    () => scene.harness.emitted.filter((line) => line.type === "result").length === THREE_RESULTS,
    "replacement cancelled",
  );
  await scene.end();

  const newInboxOps = scene.harness.transcriptLines
    .map((line) => parsedRecord(line))
    .filter(
      (record): record is JsonRecord =>
        record !== undefined && record.type === "queue-operation" && record.commandUuid === "inbox-new",
    )
    .map((record) => stringField(record, "reason"));
  expect(newInboxOps).not.toContain("inbox_entered");
});
