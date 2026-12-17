import { expect, test } from "bun:test";
import { type FakeAgy, updateEnvelope } from "./_acp-fake.ts";
import {
  BACKGROUND_TASK,
  createSteerableAgy,
  emitReply,
  promptCalls,
  queueFollowUp,
  SETTLE_MS,
  type SteerWorld,
  sendSuiteToBackground,
  sessionStates,
  startTurn,
  wasDrawn,
} from "./_acp-steer-scene.ts";
import { linesRead, waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";

/*
 * Behavior tests for the edges of a Desktop turn that ends at `agy`'s reply while `agy` holds `session/prompt` open:
 * a reply step of `agy`'s own work that lands after the next turn began, a call still running when a turn closes,
 * ACP and the transcript arriving in either order, and parallel calls of which one goes to the background.
 */

/** Long enough for an idle-timed turn of `agy`'s own to close in a test. */
const OWN_TURN_IDLE_MS = 20;
/** The turns of the first test: the first, and the next message's, inside which what `agy` said between is drawn. */
const TWO_TURNS = 2;
/** The turns ended before the next message was read: the first alone. */
const TURNS_BEFORE_READ = 1;
/** Calls `agy` makes in one step. The command the suite's task is of is the second: the first has its title. */
const PARALLEL_CALLS = [
  ["read-1", "README.md", "read"],
  ["cmd-a", "mac suite", "execute"],
  ["cmd-b", "bun test", "execute"],
] as const;
/** What `agy` answers itself while the task runs on. */
const PARALLEL_ANSWERS = [
  ["cmd-a", "12 pass"],
  ["read-1", "# seatd"],
] as const;

function resultsOf(world: SteerWorld): readonly JsonRecord[] {
  return world.harness.emitted.filter((line) => line.type === "result");
}

function answersTo(world: SteerWorld, toolCallId: string): readonly JsonRecord[] {
  return world.harness.emitted.filter(
    (line) => line.type === "user" && JSON.stringify(line).includes(`"tool_use_id":"${toolCallId}"`),
  );
}

function assistantFramesWith(world: SteerWorld, text: string): readonly JsonRecord[] {
  return world.harness.emitted.filter(
    (line) => line.type === "assistant" && JSON.stringify(line).includes(text),
  );
}

/** A turn whose reply leaves the suite running, so it ends at the reply while `agy` holds the first prompt. */
async function endFirstTurnAtReply(options: {
  later?(index: number): Promise<AcpAnswer> | AcpAnswer;
  readonly unsolicitedIdleMs?: number;
}): Promise<{ readonly world: SteerWorld; readonly firstPrompt: PromiseWithResolvers<AcpAnswer> }> {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  // As agy does, a later prompt makes it answer the one it held at once.
  const agy = createSteerableAgy(firstPrompt, (index: number): Promise<AcpAnswer> | AcpAnswer => {
    firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    return options.later?.(index) ?? { kind: "result", result: { stopReason: "end_turn" } };
  });
  const world = await startTurn(agy, {
    firstPrompt,
    canSteerTurns: true,
    ...(options.unsolicitedIdleMs !== undefined && { unsolicitedIdleMs: options.unsolicitedIdleMs }),
  });
  sendSuiteToBackground(world);
  await emitReply(world, "The suite runs in the background.");
  await waitUntil(() => resultsOf(world).length === 1);
  return { world, firstPrompt };
}

async function finish(world: SteerWorld): Promise<void> {
  await Bun.sleep(SETTLE_MS);
  world.stdin.end();
  await world.running;
}

test("agy's own reply step landing after the next turn began does not end that turn before agy read its message", async () => {
  const secondPrompt = Promise.withResolvers<AcpAnswer>();
  const { world } = await endFirstTurnAtReply({ later: () => secondPrompt.promise });
  world.agy.emit(
    updateEnvelope({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Half the suite passed." },
    }),
  );
  // ACP alone opens no turn: the person's next turn draws what agy said first, inside it.
  await linesRead();
  queueFollowUp(world);
  await waitUntil(() => promptCalls(world.agy).length === 2);
  world.wakeup.emit({
    kind: "planner",
    thinking: "",
    content: "Half the suite passed.",
    toolCalls: [],
    usage: undefined,
  });
  await Bun.sleep(SETTLE_MS);
  const resultsBeforeRead = resultsOf(world).length;
  world.wakeup.emit({ kind: "user_input" });
  await emitReply(world, "Linux checked.");
  await waitUntil(() => resultsOf(world).length === TWO_TURNS);
  secondPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await finish(world);

  expect(resultsBeforeRead).toBe(TURNS_BEFORE_READ);
  expect(resultsOf(world)).toHaveLength(TWO_TURNS);
  expect(sessionStates(world)).toEqual(["running", "idle", "running", "idle"]);
  const drawnAt = world.harness.emitted.findIndex((line) =>
    JSON.stringify(line).includes("Half the suite passed."),
  );
  const followUpAt = world.harness.emitted.findIndex((line) => line.type === "user" && line.uuid === "u-2");
  expect(drawnAt).toBeGreaterThan(followUpAt);
});

test("a call agy began with no turn open is drawn inside the next message's turn and answered there, once", async () => {
  const { world } = await endFirstTurnAtReply({});
  world.agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-own",
      title: "git status",
      kind: "execute",
    }),
  );
  await linesRead();
  queueFollowUp(world);
  await waitUntil(() => promptCalls(world.agy).length === 2);
  world.agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd-own",
      status: "completed",
      rawOutput: "clean",
    }),
  );
  await finish(world);

  const { emitted } = world.harness;
  expect(answersTo(world, "cmd-own")).toHaveLength(1);
  const isFollowUp = (line: JsonRecord): boolean => line.type === "user" && line.uuid === "u-2";
  const callAt = emitted.findIndex(
    (line) => line.type === "assistant" && JSON.stringify(line).includes("cmd-own"),
  );
  expect(callAt).toBeGreaterThan(emitted.findIndex(isFollowUp));
});

test("a reply step read before ACP's last chunk ends the turn with the whole reply, and the late chunk is not a turn", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => ({ kind: "result", result: { stopReason: "end_turn" } }));
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  sendSuiteToBackground(world);
  agy.emit(
    updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " The suite " } }),
  );
  await waitUntil(() => wasDrawn(world, " The suite "));
  // The step holds all its text, the scene's first chunk with it.
  const reply = "Suite started. The suite runs in the background.";
  world.wakeup.emit({ kind: "planner", thinking: "", content: reply, toolCalls: [], usage: undefined });
  await waitUntil(() => resultsOf(world).length === 1);
  agy.emit(
    updateEnvelope({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "runs in the background." },
    }),
  );
  await finish(world);

  expect(resultsOf(world)).toHaveLength(1);
  expect(sessionStates(world)).toEqual(["running", "idle"]);
  expect(assistantFramesWith(world, "runs in the background.")).toHaveLength(1);
});

test("a late chunk starting on a word-boundary space matches the drawn tail and opens no second turn", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => ({ kind: "result", result: { stopReason: "end_turn" } }));
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  sendSuiteToBackground(world);
  agy.emit(
    updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " The suite" } }),
  );
  await waitUntil(() => wasDrawn(world, " The suite"));
  const reply = "Suite started. The suite runs in the background.";
  world.wakeup.emit({ kind: "planner", thinking: "", content: reply, toolCalls: [], usage: undefined });
  await waitUntil(() => resultsOf(world).length === 1);
  agy.emit(
    updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " runs" } }),
  );
  agy.emit(
    updateEnvelope({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: " in the background." },
    }),
  );
  await finish(world);

  expect(resultsOf(world)).toHaveLength(1);
  expect(sessionStates(world)).toEqual(["running", "idle"]);
  expect(assistantFramesWith(world, "runs in the background.")).toHaveLength(1);
});

test("while agy holds a prompt open, its own step read first from the transcript is drawn once, from ACP", async () => {
  const { world } = await endFirstTurnAtReply({ unsolicitedIdleMs: OWN_TURN_IDLE_MS });
  world.wakeup.emit({
    kind: "wakeup_message",
    sender: BACKGROUND_TASK,
    taskId: BACKGROUND_TASK,
    status: "completed",
    summary: "All tests passed.",
  });
  world.wakeup.emit({
    kind: "planner",
    thinking: "",
    content: "Mac passed.",
    toolCalls: [],
    usage: undefined,
  });
  world.agy.emit(
    updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Mac passed." } }),
  );
  await waitUntil(() => resultsOf(world).length === 2);
  await finish(world);

  expect(assistantFramesWith(world, "Mac passed.")).toHaveLength(1);
  expect(sessionStates(world)).toEqual(["running", "idle", "running", "idle"]);
});

/** `agy` as its launch witness saw it: the task the suite became was announced for `callId`. */
function witnessedFor(agy: FakeAgy, callId: string): FakeAgy {
  const announced = new Map([[BACKGROUND_TASK, callId]]);
  return {
    ...agy,
    connection: { ...agy.connection, bindings: { callOf: (name: string) => announced.get(name) } },
  };
}

/** A read and two commands open at once; the transcript says a task began, then `agy` answers the first two. */
async function runParallelCalls(
  agy: FakeAgy,
  firstPrompt: PromiseWithResolvers<AcpAnswer>,
): Promise<SteerWorld> {
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  for (const [toolCallId, title, kind] of PARALLEL_CALLS) {
    agy.emit(updateEnvelope({ sessionUpdate: "tool_call", toolCallId, title, kind }));
  }
  await waitUntil(() => wasDrawn(world, "cmd-b"));
  sendSuiteToBackground(world);
  for (const [toolCallId, rawOutput] of PARALLEL_ANSWERS) {
    agy.emit(
      updateEnvelope({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput }),
    );
  }
  await waitUntil(() => answersTo(world, "read-1").length === 1);
  firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => resultsOf(world).length === 1);
  await finish(world);
  return world;
}

test("of parallel calls, the one the task was announced for goes to the background, and the others keep their own results", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => ({ kind: "result", result: { stopReason: "end_turn" } }));
  // The suite's title is the first command's here: the task is the second command's by its launch, not by words.
  const world = await runParallelCalls(witnessedFor(agy, "cmd-b"), firstPrompt);

  expect(JSON.stringify(answersTo(world, "cmd-b"))).toContain("running as a background task");
  expect(JSON.stringify(answersTo(world, "cmd-a"))).toContain("12 pass");
  expect(JSON.stringify(answersTo(world, "read-1"))).toContain("# seatd");
  expect(answersTo(world, "cmd-a")).toHaveLength(1);
});

test("of parallel commands none of which the task can be tied to, none is answered as the one in the background", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => ({ kind: "result", result: { stopReason: "end_turn" } }));
  const world = await runParallelCalls(agy, firstPrompt);

  expect(JSON.stringify(answersTo(world, "cmd-a"))).toContain("12 pass");
  expect(answersTo(world, "cmd-a")).toHaveLength(1);
  expect(JSON.stringify(answersTo(world, "cmd-b"))).not.toContain("running as a background task");
  // The task is still shown, as a row of its own.
  expect(world.harness.emitted.filter((line) => line.tool_use_id === BACKGROUND_TASK)).toHaveLength(1);
});
