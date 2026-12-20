import { expect, test } from "bun:test";
import { manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { settled } from "./_acp-background-turn-world.ts";
import {
  assistantTexts,
  emitPlannerReply,
  emitText,
  READ_NOTE,
  replayUuids,
  startHeldPollReply,
  waitQuiet,
} from "./_acp-end-turn-helpers.ts";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { endTurnFrameViolations } from "./_acp-session-end-turn-checks.ts";
import { promptsOf, promptTextOf } from "./_acp-steer-read-scene.ts";
import { createSteerableAgy, readStepOf, startTurn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Regression tests for post-turn event ordering during async finalization (held prompt answer, agent exit,
 * owed reply tail), clipped/whitespace-differing late chunks, and reverse lost-copy watcher isolation.
 */

const END_TURN: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const CANCELLED: AcpAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const SETTLE_WAIT_MS = 50;
const POST_TURN_IDLE_MS = 15;
const LONG_IDLE_CHECK_MS = 500_000;

function statesOf(frames: readonly JsonRecord[]): readonly (string | undefined)[] {
  return frames
    .filter((line) => line.type === "system" && line.subtype === "session_state_changed")
    .map((line) => stringField(line, "state"));
}

test("buffered ACP thought followed by held-prompt resolution closes cleanly instead of staying running", async () => {
  const world = await startHeldPollReply();
  emitPlannerReply(world.wakeup, "Suite started.");
  await world.wakeup.pollStarted;

  world.agy.emit(
    updateEnvelope({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Reflecting." } }),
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

test("agent exit during a held final poll still delivers buffered ACP text before detaching", async () => {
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
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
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

test("clipped planner reply followed by multi-chunk untruncated ACP text emits no truncation marker", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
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

const NATIVE_APPEND_HELLO: JsonRecord = {
  agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
};

interface TwoLaunchPlanWorld {
  readonly first: ReturnType<typeof createCancelableAgy>;
  readonly second: ReturnType<typeof createCancelableAgy>;
  readonly wakeup: ReturnType<typeof createFakeWakeupWatch>;
  readonly harness: ReturnType<typeof createSessionHarness>;
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly running: Promise<void>;
}

function createCancelableAgy(): { readonly agy: FakeAgy; exit(): void } {
  let active: PromiseWithResolvers<AcpAnswer> | undefined;
  const base = createFakeAgy((method) => {
    if (method === "initialize") {
      return { kind: "result", result: NATIVE_APPEND_HELLO };
    }
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method !== "session/prompt") {
      return { kind: "result", result: {} };
    }
    const next = Promise.withResolvers<AcpAnswer>();
    active?.resolve(END_TURN);
    active = next;
    return next.promise;
  });
  const agy: FakeAgy = {
    ...base,
    connection: {
      ...base.connection,
      notify: (method: string, params: JsonRecord): boolean => {
        if (method === "session/cancel") {
          active?.resolve(CANCELLED);
          active = undefined;
        }
        return base.connection.notify(method, params);
      },
      notifyFlushed: (method: string, params: JsonRecord): Promise<boolean> =>
        Promise.resolve(agy.connection.notify(method, params)),
    },
  };
  return {
    agy,
    exit: (): void => {
      active?.resolve({ kind: "ended" });
      active = undefined;
      agy.closeIncoming();
    },
  };
}

async function startTwoLaunchPlanSession(): Promise<TwoLaunchPlanWorld> {
  const first = createCancelableAgy();
  const second = createCancelableAgy();
  const wakeup = createFakeWakeupWatch();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon", "--permission-mode=plan"],
    agy: first.agy,
    wakeupWatch: wakeup.port,
  });
  let starts = 0;
  const stdin = createLineStream();
  const running = runAcpSession(
    {
      ...harness.deps,
      canSteerTurns: true,
      startAgy: async (...args) => {
        starts += 1;
        if (starts === 1) {
          return await harness.deps.startAgy(...args);
        }
        return { connection: second.agy.connection, reason: "" };
      },
    },
    stdin.iterable,
  );
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined, "init");
  return { first, second, wakeup, harness, stdin, running };
}

test("reverse lost-copy ambiguity (plan backup vs default /plan backup) never enables watching on replacement", async () => {
  const { first, second, wakeup, harness, stdin, running } = await startTwoLaunchPlanSession();
  stdin.push({ type: "user", uuid: "u-old", message: { role: "user", content: "backup" } });
  await waitUntil(() => promptsOf(first.agy).length === 1, "first prompt");
  emitText(first.agy, "Working.");
  await waitUntil(() => JSON.stringify(harness.emitted).includes("Working."), "first drew output");
  first.exit();
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"), "first turn ended");
  stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: "default" }));
  await waitUntil(() => findControlReply(harness.emitted, "mode-1") !== undefined, "mode default");
  stdin.push({ type: "user", uuid: "u-lit", message: { role: "user", content: "/plan backup" } });
  await waitUntil(() => promptsOf(second.agy).length === 1, "replacement prompt");
  expect(promptTextOf(first.agy, 1)).toBe("backup");
  expect(promptTextOf(second.agy, 1)).toBe("/plan backup");
  wakeup.emit({
    kind: "user_input",
    content: `<USER_REQUEST>\n/plan backup\n</USER_REQUEST>\n${READ_NOTE}`,
  });
  await waitQuiet(harness, second.agy);
  stdin.push({ type: "user", uuid: "u-steer", message: { role: "user", content: "follow-up" } });
  await waitUntil(() => promptsOf(second.agy).length === 2, "steer given once");
  const echoedBeforeStop = replayUuids(harness.emitted).includes("u-steer");
  stdin.push(controlLine("stop-1", { subtype: "interrupt" }));
  await waitUntil(() => findControlReply(harness.emitted, "stop-1") !== undefined, "stopped");
  await waitQuiet(harness, second.agy);
  const promptCountAfterStop = promptsOf(second.agy).length;
  stdin.end();
  await running;
  expect(echoedBeforeStop).toBe(true);
  expect(promptCountAfterStop).toBe(2);
});
