import { expect, test } from "bun:test";
import { manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { settled } from "./_acp-background-turn-world.ts";
import {
  assistantStopReasons,
  assistantTexts,
  createHeldPollWakeup,
  emitCheckpointStep,
  emitPlannerReply,
  emitText,
  endTurnFrameCount,
  type HeldPollWakeup,
  READ_NOTE,
  waitQuiet,
} from "./_acp-end-turn-helpers.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  parsedRecord,
} from "./_acp-fake.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import { END_TURN } from "./_acp-model-answers.ts";
import { endTurnFrameViolations } from "./_acp-session-end-turn-checks.ts";
import { promptsOf, promptTextOf, startReadScene } from "./_acp-steer-read-scene.ts";
import {
  BACKGROUND_TASK,
  createSteerableAgy,
  emitReply,
  readStepOf,
  sendSuiteToBackground,
  sessionStates,
  startTurn,
  wasDrawn,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Regression tests for reply-end settlement boundaries, mid-turn wakeup separation with steering enabled,
 * compacted-tool + steer ordering, and default-mode lost-copy protection against false plan-prefix receipts.
 */

const CANCELLED: AgentAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const SETTLE_WAIT_MS = 50;
const POST_TURN_IDLE_MS = 15;
const CHECKPOINT_STEP = 9;
const THREE_RESULTS = 3;

interface HeldPollOutcome {
  readonly endTurnsWhilePollHeld: number;
  readonly endTurnsAfterMidFinalEvents: number;
  readonly emitted: readonly JsonRecord[];
}

async function startHeldPollSession(): Promise<{
  readonly firstPrompt: PromiseWithResolvers<AgentAnswer>;
  readonly agy: ReturnType<typeof createSteerableAgy>;
  readonly wakeup: HeldPollWakeup;
  readonly turnTimer: ReturnType<typeof manualPipeTimer>;
  readonly harness: ReturnType<typeof createSessionHarness>;
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly running: Promise<void>;
}> {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END_TURN);
  const wakeup = createHeldPollWakeup();
  const turnTimer = manualPipeTimer();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    wakeupWatch: wakeup.port,
    unsolicitedIdleMs: POST_TURN_IDLE_MS,
  });
  const stdin = createLineStream();
  const running = runAcpSession(
    { ...harness.deps, canSteerTurns: true, replySettleMs: SETTLE_WAIT_MS, turnTimer },
    stdin.iterable,
  );
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined, "init");
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run mac suite" } });
  await waitUntil(() => JSON.stringify(harness.emitted).includes("Suite started."), "started");
  wakeup.emit(readStepOf(agy, 1));
  return { firstPrompt, agy, wakeup, turnTimer, harness, stdin, running };
}

async function runHeldFinalPollCase(mode: "immediate" | "settled"): Promise<HeldPollOutcome> {
  const { firstPrompt, agy, wakeup, turnTimer, harness, stdin, running } = await startHeldPollSession();
  if (mode === "immediate") {
    wakeup.emit({
      kind: "tool_result",
      status: "RUNNING",
      content: `Tool is running as a background task with task id: ${BACKGROUND_TASK}`,
      backgroundTaskId: BACKGROUND_TASK,
      backgroundDescription: "mac suite",
    });
  }
  emitPlannerReply(wakeup, "Suite started.");
  if (mode === "settled") {
    await waitQuiet(harness, agy);
    turnTimer.advance(SETTLE_WAIT_MS);
  }
  await wakeup.pollStarted;

  const endTurnsWhilePollHeld = endTurnFrameCount(harness.emitted);
  emitCheckpointStep(wakeup, CHECKPOINT_STEP, "Compacted during final poll.");
  emitText(agy, "Post-turn update.");
  await waitQuiet(harness, agy);
  const endTurnsAfterMidFinalEvents = endTurnFrameCount(harness.emitted);

  wakeup.releasePoll();
  await waitUntil(() => JSON.stringify(harness.emitted).includes("Post-turn update."), "post-turn drawn");
  turnTimer.advance(POST_TURN_IDLE_MS);
  await waitUntil(() => harness.emitted.filter((line) => line.type === "result").length === 2, "results");
  firstPrompt.resolve(END_TURN);
  stdin.end();
  await running;
  return { endTurnsWhilePollHeld, endTurnsAfterMidFinalEvents, emitted: harness.emitted };
}

test("holding the final transcript poll never emits end_turn before result on immediate reply-end", async () => {
  const outcome = await runHeldFinalPollCase("immediate");
  expect([outcome.endTurnsWhilePollHeld, outcome.endTurnsAfterMidFinalEvents]).toEqual([0, 0]);
  expect(endTurnFrameViolations(outcome.emitted)).toEqual([]);
  expect(assistantTexts(outcome.emitted)).toEqual(["Suite started.", "Post-turn update."]);
});

test("holding the final transcript poll never emits end_turn before result on settled reply-end", async () => {
  const outcome = await runHeldFinalPollCase("settled");
  expect([outcome.endTurnsWhilePollHeld, outcome.endTurnsAfterMidFinalEvents]).toEqual([0, 0]);
  expect(endTurnFrameViolations(outcome.emitted)).toEqual([]);
  expect(assistantTexts(outcome.emitted)).toEqual(["Suite started.", "Post-turn update."]);
});

test("two planner replies separated by a wakeup with steering enabled stay separate and persist to JSONL", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END_TURN);
  const turnTimer = manualPipeTimer();
  const world = await startTurn(agy, {
    firstPrompt,
    canSteerTurns: true,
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

test("an outstanding compacted tool and a read steer never emit end_turn before the steered user echo", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const secondPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => secondPrompt.promise);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });

  agy.emit(updateOf({ sessionUpdate: "tool_call", toolCallId: "cmd-1", title: "sleep 10", kind: "execute" }));
  await waitUntil(() => wasDrawn(world, "cmd-1"), "tool drawn");
  emitCheckpointStep(world.wakeup, CHECKPOINT_STEP, "Compacted while tool open.");
  await waitUntil(
    () => world.harness.emitted.some((line) => line.type === "system" && line.subtype === "compact_boundary"),
    "compacted",
  );

  world.stdin.push({ type: "user", uuid: "u-steer", message: { role: "user", content: "Wrap up" } });
  await waitUntil(() => promptsOf(agy).length === 2, "steer sent");
  world.wakeup.emit(readStepOf(agy, 2));
  sendSuiteToBackground(world);
  await emitReply(world, "Wrapped up.");
  await waitUntil(() => world.harness.emitted.some((line) => line.type === "result"), "result");
  firstPrompt.resolve(END_TURN);
  secondPrompt.resolve(END_TURN);
  world.stdin.end();
  await world.running;

  const echoAt = world.harness.emitted.findIndex((line) => line.type === "user" && line.uuid === "u-steer");
  const resultAt = world.harness.emitted.findIndex((line) => line.type === "result");
  expect(echoAt).toBeGreaterThan(-1);
  expect(echoAt).toBeLessThan(resultAt);
  expect(endTurnFrameViolations(world.harness.emitted)).toEqual([]);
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
