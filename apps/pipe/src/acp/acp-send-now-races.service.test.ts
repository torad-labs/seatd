import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import {
  agyReads,
  backgroundTheSuite,
  countOf,
  createSteerableAgy,
  emitReply,
  PEER_ORIGIN,
  promptCalls,
  sendSuiteToBackground,
  startTurn,
  UNSTEERED_WAIT_MS,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * Edge-case races around Send now on `seatd-pipe --agy`:
 * 1. A message sent now waits for the turn it stops to end, whatever `agy` still writes of that turn.
 * 2. Peer messages the stopped or failed turn left unread run after the message sent now, in the order sent.
 * 3. `background_tasks` during a stop answers false, and the stop tells the open command's row no end.
 * 4. In a turn `agy` began itself, a person's `next` message runs at once and one sent now stops that turn.
 */

const END: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const CANCELLED: AgentAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const FAILED: AgentAnswer = { kind: "refused", message: "Internal error" };
const PEER_MESSAGES = [
  ["p-1", "Peer first"],
  ["p-2", "Peer second"],
] as const;
const SECOND = 2;
const THIRD = 3;
/** A command `agy` holds in the foreground. */
const OPEN_COMMAND = { name: "run_command", title: "sleep 12", kind: "execute" };

function replyOf(emitted: readonly JsonRecord[], requestId: string): JsonRecord | undefined {
  return recordField(recordField(findControlReply(emitted, requestId), "response"), "response");
}

function inboxPrompt(uuid: string, priority: "next" | "now", content: string): JsonRecord {
  return { type: "user", uuid, priority, seatdInbox: true, message: { role: "user", content } };
}

test("a message sent now waits for the stopped turn to end, though agy writes its reply before that", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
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
  await waitUntil(() => agy.calls.some((call) => call.method === "stop"));
  // A reply step lands before agy has stopped: it must not release u-now early.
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

for (const { name, answer } of [
  { name: "stopped", answer: CANCELLED },
  { name: "failed", answer: FAILED },
]) {
  test(`peer messages agy had not read when its turn ${name} run after a message sent now, in the order they were sent`, async () => {
    const firstPrompt = Promise.withResolvers<AgentAnswer>();
    const agy = createSteerableAgy(firstPrompt, () => END);
    const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
    for (const [uuid, content] of PEER_MESSAGES) {
      world.stdin.push({ type: "user", uuid, origin: PEER_ORIGIN, message: { role: "user", content } });
    }
    await waitUntil(() => promptCalls(agy).length === THIRD);
    world.stdin.push({
      type: "user",
      uuid: "u-now",
      priority: "now",
      message: { role: "user", content: "Human now" },
    });
    await waitUntil(() => agy.calls.some((call) => call.method === "stop"));
    const promptsBeforeTheEnd = promptCalls(agy).length;
    firstPrompt.resolve(answer);
    await waitUntil(() => promptCalls(agy).length > THIRD, "the message sent now given to agy");
    world.stdin.end();
    await world.running;

    expect(promptsBeforeTheEnd).toBe(THIRD);
    const given = JSON.stringify(
      promptCalls(agy)
        .slice(THIRD)
        .map((call) => call.prompt),
    );
    expect(given.match(/Human now|Peer first|Peer second/gu)).toEqual([
      "Human now",
      "Peer first",
      "Peer second",
    ]);
  });
}

/** A command is open when Desktop interrupts the turn and asks, during the cancel, to move it to the background. */
async function interruptOpenCommand(): Promise<{
  readonly emitted: readonly JsonRecord[];
  readonly resultsBeforeSecondEnd: number;
}> {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const secondPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => secondPrompt.promise);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  agy.emit(updateOf({ sessionUpdate: "tool_call", toolCallId: "bash-1", ...OPEN_COMMAND }));
  await waitUntil(() => world.harness.emitted.some((line) => line.subtype === "task_started"));
  world.stdin.push({
    type: "user",
    uuid: "u-now",
    priority: "now",
    message: { role: "user", content: "Stop" },
  });
  await waitUntil(() => agy.calls.some((call) => call.method === "stop"));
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

test("in a turn agy began itself, a person's next message runs at once, and one sent now stops that turn and runs", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  const results = (): number => countOf(world.harness.emitted, (line) => line.type === "result");
  const beginOwnTurn = async (toolCallId: string): Promise<void> => {
    agy.emit(updateOf({ sessionUpdate: "tool_call", toolCallId, title: "bun test", kind: "execute" }));
    await waitUntil(() => JSON.stringify(world.harness.emitted).includes(toolCallId));
  };
  backgroundTheSuite(world);
  firstPrompt.resolve(END);
  await waitUntil(() => results() === 1);
  // The background task ends, and `agy` begins a turn of its own on it.
  await beginOwnTurn("self-1");
  world.stdin.push(inboxPrompt("u-next", "next", "Run me immediately"));
  await waitUntil(() => promptCalls(agy).length === SECOND && results() === THIRD);
  const stopsForTheNext = agy.calls.filter((call) => call.method === "stop").length;
  await beginOwnTurn("self-2");
  world.stdin.push(inboxPrompt("u-now", "now", "Stop what you are doing"));
  await waitUntil(() => promptCalls(agy).length === THIRD);
  world.stdin.end();
  await world.running;

  expect(stopsForTheNext).toBe(0);
  expect(JSON.stringify(promptCalls(agy)[1]?.prompt)).toContain("Run me immediately");
  expect(JSON.stringify(promptCalls(agy)[2]?.prompt)).toContain("Stop what you are doing");
  const methods = agy.calls.map((call) => call.method);
  expect(methods.indexOf("stop")).toBeLessThan(methods.lastIndexOf("prompt"));
  expect(methods).toContain("stop");
});
