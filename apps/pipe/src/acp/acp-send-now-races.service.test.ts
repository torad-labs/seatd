import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import {
  agyReads,
  backgroundTheSuite,
  countOf,
  createSteerableAgy,
  emitReply,
  PEER_ORIGIN,
  PERMISSION_REFUSAL,
  promptCalls,
  SETTLE_MS,
  sendSuiteToBackground,
  startTurn,
  UNSTEERED_WAIT_MS,
} from "./_acp-steer-scene.ts";
import { linesRead, waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Edge-case races around Send now on `seatd-pipe --acp`:
 * 1. An interrupt disarms early reply-end so Send now waits for `session/cancel` instead of hitting stopping refusal.
 * 2. A refused peer steer never jumps ahead of a queued `priority: "now"` interrupt, and out-of-order peer refusals
 *    preserve send order.
 * 3. `background_tasks` during a cancel answers false, and the cancel tells the open command's row no end.
 * 4. A `priority: "now"` arriving while a normal turn is opening runs first, and waiting prompts get `enqueue` marks.
 * 5. An active unsolicited `selfTurn` runs human `next` messages immediately while `priority: "now"` cancels `heldPrompt`.
 */

const END: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const CANCELLED: AcpAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const SECOND = 2;
const THIRD = 3;
const FIFTH = 5;
/** A command `agy` holds in the foreground. */
const OPEN_COMMAND = { name: "run_command", title: "sleep 12", kind: "execute" };

function replyOf(emitted: readonly JsonRecord[], requestId: string): JsonRecord | undefined {
  return recordField(recordField(findControlReply(emitted, requestId), "response"), "response");
}

function inboxPrompt(uuid: string, priority: "next" | "now", content: string): JsonRecord {
  return { type: "user", uuid, priority, seatdInbox: true, message: { role: "user", content } };
}

test("interrupt disarms endTurnAtReply so priority now waits for session/cancel instead of racing into agy", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  sendSuiteToBackground(world);
  world.stdin.push({
    type: "user",
    uuid: "u-now",
    priority: "now",
    seatdInbox: true,
    message: { role: "user", content: "Force through" },
  });
  await waitUntil(() => agy.calls.some((call) => call.method === "session/cancel"));
  // A no-tool-call planner step lands before agy finishes cancelling: it must not release u-now early.
  world.wakeup.emit({ kind: "planner", thinking: "", content: "Done.", toolCalls: [], usage: undefined });
  await Bun.sleep(UNSTEERED_WAIT_MS);
  const promptsBeforeCancelSettled = promptCalls(agy).length;
  firstPrompt.resolve(CANCELLED);
  await waitUntil(() => promptCalls(agy).length === SECOND);
  agyReads(world, SECOND);
  await waitUntil(() => countOf(world.harness.emitted, (line) => line.type === "result") === SECOND);
  world.stdin.end();
  await world.running;

  expect(promptsBeforeCancelSettled).toBe(1);
  expect(JSON.stringify(promptCalls(agy)[1]?.prompt)).toContain("Force through");
});

test("a refused peer steer never jumps ahead of priority now, and out-of-order peer refusals keep send order", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const peerA = Promise.withResolvers<AcpAnswer>();
  const peerB = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, (index) => {
    if (index === SECOND) {
      return peerA.promise;
    }
    if (index === THIRD) {
      return peerB.promise;
    }
    return END;
  });
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  world.stdin.push({
    type: "user",
    uuid: "p-1",
    origin: PEER_ORIGIN,
    message: { role: "user", content: "Peer first" },
  });
  await waitUntil(() => promptCalls(agy).length === SECOND);
  world.stdin.push({
    type: "user",
    uuid: "p-2",
    origin: PEER_ORIGIN,
    message: { role: "user", content: "Peer second" },
  });
  await waitUntil(() => promptCalls(agy).length === THIRD);
  world.stdin.push({
    type: "user",
    uuid: "u-now",
    priority: "now",
    message: { role: "user", content: "Human now" },
  });
  await waitUntil(() => agy.calls.some((call) => call.method === "session/cancel"));
  // Refuse second peer before first peer while Turn 1 is still cancelling.
  peerB.resolve(PERMISSION_REFUSAL);
  await Bun.sleep(SETTLE_MS);
  peerA.resolve(PERMISSION_REFUSAL);
  await Bun.sleep(UNSTEERED_WAIT_MS);
  const promptsBeforeCancel = promptCalls(agy).length;
  firstPrompt.resolve(CANCELLED);
  await waitUntil(() => promptCalls(agy).length === FIFTH + 1);
  world.stdin.end();
  await world.running;

  expect(promptsBeforeCancel).toBe(THIRD);
  const afterCancel = promptCalls(agy)
    .slice(THIRD)
    .map((call) => JSON.stringify(call.prompt));
  expect(afterCancel[0]).toContain("Human now");
  expect(afterCancel[1]).toContain("Peer first");
  expect(afterCancel[2]).toContain("Peer second");
});

/** A command is open when Desktop interrupts the turn and asks, during the cancel, to move it to the background. */
async function interruptOpenCommand(): Promise<{
  readonly emitted: readonly JsonRecord[];
  readonly resultsBeforeSecondEnd: number;
}> {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const secondPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => secondPrompt.promise);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  agy.emit(updateEnvelope({ sessionUpdate: "tool_call", toolCallId: "bash-1", ...OPEN_COMMAND }));
  await waitUntil(() => world.harness.emitted.some((line) => line.subtype === "task_started"));
  world.stdin.push({
    type: "user",
    uuid: "u-now",
    priority: "now",
    message: { role: "user", content: "Stop" },
  });
  await waitUntil(() => agy.calls.some((call) => call.method === "session/cancel"));
  world.stdin.push(
    controlLine(
      "bg-during-cancel",
      wireObject([
        ["subtype", "background_tasks"],
        ["tool_use_id", "bash-1"],
      ]),
    ),
  );
  await waitUntil(() => findControlReply(world.harness.emitted, "bg-during-cancel") !== undefined);
  firstPrompt.resolve(CANCELLED);
  await waitUntil(() => promptCalls(agy).length === SECOND);
  agyReads(world, SECOND);
  // The interrupted command is not known to run: a planner step must not end Turn 2 early on its account.
  await emitReply(world, "Still working.");
  await Bun.sleep(UNSTEERED_WAIT_MS);
  const resultsBeforeSecondEnd = countOf(world.harness.emitted, (line) => line.type === "result");
  secondPrompt.resolve(END);
  await waitUntil(() => countOf(world.harness.emitted, (line) => line.type === "result") === SECOND);
  world.stdin.end();
  await world.running;
  return { emitted: world.harness.emitted, resultsBeforeSecondEnd };
}

test("background_tasks during a cancel answers false, and the cancel tells the open command's row no end", async () => {
  const { emitted, resultsBeforeSecondEnd } = await interruptOpenCommand();

  const reply = replyOf(emitted, "bg-during-cancel");
  expect(reply?.backgrounded).toBe(false);
  expect(reply?.error_code).toBe("unsupported_request");
  expect(resultsBeforeSecondEnd).toBe(1);
  // No exit of the command was seen: its row is told no end, is listed, and says its end is not known.
  const ofCommand = emitted.filter((line) => line.tool_use_id === "bash-1");
  const row = ofCommand.find((line) => line.subtype === "task_started");
  expect(ofCommand.some((line) => line.subtype === "task_notification")).toBe(false);
  const listed = arrayField(
    emitted.findLast((line) => line.subtype === "background_tasks_changed"),
    "tasks",
  );
  expect(listed.filter(isJsonRecord).map((task) => task.task_id)).toEqual([row?.task_id]);
  const said = ofCommand.findLast((line) => line.subtype === "task_progress");
  expect(stringField(said, "summary")).toContain("not seen to end");
});

test("priority now arriving while a normal prompt is opening preempts it and writes its enqueue record", async () => {
  const opening = Promise.withResolvers<AcpAnswer>();
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return opening.promise;
    }
    return END;
  });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(inboxPrompt("u-first", "next", "Opened first"));
  await waitUntil(() => agy.calls.some((call) => call.method === "session/new"));
  stdin.push(inboxPrompt("u-now", "now", "Preempt now"));
  opening.resolve({ kind: "result", result: ROSTER_RESULT });
  stdin.end();
  await running;

  const given = promptCalls(agy).map((call) => JSON.stringify(call.prompt));
  expect(given).toHaveLength(SECOND);
  expect(given[0]).toContain("Preempt now");
  expect(given[1]).toContain("Opened first");
  expect(
    harness.transcriptLines.some(
      (line) => line.includes('"operation":"enqueue"') && line.includes("u-first"),
    ),
  ).toBe(true);
});

test("an active unsolicited selfTurn runs human next messages immediately without queueing while priority now cancels heldPrompt", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const secondPrompt = Promise.withResolvers<AcpAnswer>();
  let count = 0;
  const agy = createSteerableAgy(firstPrompt, () => {
    count += 1;
    if (count === 1) {
      return secondPrompt.promise;
    }
    return END;
  });
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  backgroundTheSuite(world);
  await waitUntil(() => countOf(world.harness.emitted, (line) => line.type === "result") === 1);
  // Background task wakes agy into an active unsolicited ACP self-turn running a tool.
  agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call",
      toolCallId: "self-cmd",
      title: "bun test",
      kind: "execute",
    }),
  );
  // ACP alone opens no turn: agy's transcript records the step.
  await linesRead();
  const ownCall = { name: "run_command", input: wireObject([["CommandLine", "bun test"]]) };
  world.wakeup.emit({ kind: "planner", thinking: "", content: "", toolCalls: [ownCall], usage: undefined });
  await waitUntil(() => JSON.stringify(world.harness.emitted).includes("self-cmd"));
  world.stdin.push(inboxPrompt("u-next", "next", "Run me immediately"));
  await waitUntil(() => promptCalls(agy).length === SECOND);
  secondPrompt.resolve(END);
  await waitUntil(() => countOf(world.harness.emitted, (line) => line.type === "result") === THIRD);
  world.stdin.push(inboxPrompt("u-now", "now", "Interrupt held prompt"));
  await waitUntil(() => agy.calls.some((call) => call.method === "session/cancel"));
  firstPrompt.resolve(CANCELLED);
  await waitUntil(() => promptCalls(agy).length === THIRD);
  agyReads(world, THIRD);
  world.stdin.end();
  await world.running;

  expect(JSON.stringify(promptCalls(agy)[1]?.prompt)).toContain("Run me immediately");
  expect(JSON.stringify(promptCalls(agy)[2]?.prompt)).toContain("Interrupt held prompt");
});
