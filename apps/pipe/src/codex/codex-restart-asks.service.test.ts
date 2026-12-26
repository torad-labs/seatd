import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { recordField, wireObject } from "../acp/acp-json.policy.ts";
import { notice, THREAD_ID } from "./_codex-restart-fake.ts";
import {
  AGENT_ID,
  answer,
  DESK,
  leaveAgentWorking,
  leaveCommandRunning,
  questionAfter,
  setServers,
  terminalsEnded,
} from "./_codex-restart-work.ts";
import {
  ask,
  beginTurn,
  closeWorld,
  endTurn,
  lastCodex,
  openRestartWorld,
  type RestartWorld,
} from "./_codex-restart-world.ts";
import { gate } from "./_codex-send-now-world.ts";

/*
 * A restart of Codex while the person is asked something else, or a stop is under way: each question is answered or
 * taken back once, by itself, and nothing is ended or told twice. Codex's app-server and the host's processes are the
 * fakes at the edge.
 */

const STEP = "wait-1";
const APPROVAL_ID = 71;
const FORM_ID = 72;
const LEFT_TASK = `${THREAD_ID}/task-4242`;

/** A turn that leaves a subagent working, in a step of its own that has no terminal. */
async function leaveAgentInStep(world: RestartWorld): Promise<void> {
  await beginTurn(world, "Look around");
  const turn = { id: "agent-turn" };
  lastCodex(world).emit(notice("turn/started", { threadId: AGENT_ID, turn }));
  const step = { id: STEP, type: "collabAgentToolCall", tool: "wait", status: "inProgress" };
  lastCodex(world).emit(notice("item/started", { threadId: AGENT_ID, turnId: turn.id, item: step }));
  await waitUntil(() => world.emitted.some((line) => line.subtype === "task_started"), "the row shown");
  await endTurn(world);
}

function pressStop(world: RestartWorld, requestId: string, task: string): void {
  const request = wireObject([
    ["subtype", "stop_task"],
    ["task_id", task],
  ]);
  world.stdin.push(controlLine(requestId, request));
}

function repliesTo(world: RestartWorld, id: string): readonly JsonRecord[] {
  return world.emitted.filter((line) => findControlReply([line], id) !== undefined);
}

async function replyTo(world: RestartWorld, id: string): Promise<JsonRecord | undefined> {
  await waitUntil(() => repliesTo(world, id).length > 0, `${id} answered`);
  return recordField(repliesTo(world, id)[0], "response");
}

function timesWithdrawn(world: RestartWorld, id: unknown): number {
  return world.emitted.filter((line) => line.type === "control_cancel_request" && line.request_id === id)
    .length;
}

function interruptsOf(world: RestartWorld): readonly unknown[] {
  return world.started.flatMap(({ codex }) =>
    codex.calls.filter((call) => call.method === "turn/interrupt").map((call) => call.params.threadId),
  );
}

function endsOf(world: RestartWorld, task: string): readonly unknown[] {
  return world.emitted
    .filter((line) => line.subtype === "task_notification" && line.task_id === task)
    .map((line) => line.status);
}

async function restarted(world: RestartWorld): Promise<void> {
  await waitUntil(() => world.started.length === 2, "Codex restarted");
}

/** Both questions open: whether to stop the subagent's turn for its step, and whether to restart Codex. */
async function bothAsked(): Promise<{
  readonly world: RestartWorld;
  readonly stop: JsonRecord;
  readonly restart: JsonRecord;
}> {
  const world = await openRestartWorld();
  await leaveAgentInStep(world);
  pressStop(world, "stop-1", STEP);
  const stop = await questionAfter(world);
  await ask(world, setServers({ desk: DESK }));
  const restart = await questionAfter(world, stop);
  return { world, stop, restart };
}

test("Wait leaves the open question about the turn as it is, and stopping that turn then restarts Codex", async () => {
  const { world, stop, restart } = await bothAsked();
  expect(JSON.stringify(stop)).toContain("Stop that turn?");
  expect(JSON.stringify(restart)).toContain("Restart it now?");
  answer(world, restart, "Wait");
  await ask(world, { subtype: "mcp_status" });
  expect(world.started).toHaveLength(1);
  expect(timesWithdrawn(world, stop.request_id)).toBe(0);
  expect(interruptsOf(world)).toEqual([]);

  answer(world, stop, "Stop the turn");
  expect(await replyTo(world, "stop-1")).toMatchObject({ subtype: "success" });
  await restarted(world);
  expect(interruptsOf(world)).toEqual([AGENT_ID]);
  expect(endsOf(world, STEP)).toEqual(["stopped"]);
  await closeWorld(world);
});

test("Stop the turn, chosen while the restart is asked about, takes that question back and restarts Codex", async () => {
  const { world, stop, restart } = await bothAsked();
  answer(world, stop, "Stop the turn");
  await restarted(world);
  expect(timesWithdrawn(world, restart.request_id)).toBe(1);
  expect(interruptsOf(world)).toEqual([AGENT_ID]);
  expect(repliesTo(world, "stop-1")).toHaveLength(1);
  await closeWorld(world);
});

test("Restart now takes the question about the turn back once, and the stop it was asked for is answered", async () => {
  const { world, stop, restart } = await bothAsked();
  answer(world, restart, "Restart now");
  await restarted(world);
  expect(await replyTo(world, "stop-1")).toMatchObject({
    subtype: "error",
    error: expect.stringContaining("ended before the person answered"),
  });
  expect(timesWithdrawn(world, stop.request_id)).toBe(1);
  expect(endsOf(world, STEP)).toEqual(["stopped"]);
  // An answer that comes late finds nothing to stop.
  answer(world, stop, "Stop the turn");
  await ask(world, { subtype: "mcp_status" });
  expect(interruptsOf(world)).toEqual([AGENT_ID]);
  expect(repliesTo(world, "stop-1")).toHaveLength(1);
  await closeWorld(world);
});

test("a subagent already being stopped when Codex is restarted is stopped once, and its stop answered", async () => {
  const { world, stop, restart } = await bothAsked();
  const interrupting = gate();
  world.interrupting = interrupting;
  answer(world, stop, "Stop the turn");
  await waitUntil(interrupting.isReached, "the subagent being stopped");
  answer(world, restart, "Restart now");
  await ask(world, { subtype: "mcp_status" });
  interrupting.open();
  await restarted(world);
  expect(await replyTo(world, "stop-1")).toMatchObject({ subtype: "success" });
  expect(interruptsOf(world)).toEqual([AGENT_ID]);
  expect(endsOf(world, STEP)).toEqual(["stopped"]);
  await closeWorld(world);
});

test("a command stopped as the restart ends it, or just before, is ended once and told once", async () => {
  for (const isStoppedFirst of [true, false]) {
    const world = await openRestartWorld();
    await leaveCommandRunning(world);
    await ask(world, setServers({ desk: DESK }));
    const question = await questionAfter(world);
    const ending = gate();
    world.ending = ending;
    if (isStoppedFirst) {
      pressStop(world, "stop-1", LEFT_TASK);
      await waitUntil(ending.isReached, "the command being ended");
      answer(world, question, "Restart now");
    } else {
      answer(world, question, "Restart now");
      await waitUntil(ending.isReached, "the command being ended");
      pressStop(world, "stop-1", LEFT_TASK);
    }
    await ask(world, { subtype: "mcp_status" });
    expect(world.started, `stopped first: ${isStoppedFirst}`).toHaveLength(1);
    ending.open();
    await restarted(world);
    expect(await replyTo(world, "stop-1")).toMatchObject({ subtype: "success" });
    expect(terminalsEnded(world)).toEqual(["4242"]);
    expect(endsOf(world, LEFT_TASK)).toEqual(["stopped"]);
    await closeWorld(world);
    expect(repliesTo(world, "stop-1")).toHaveLength(1);
  }
});

test("whatever a subagent still asks or waits for on Desktop goes with its Codex, each told once", async () => {
  const world = await openRestartWorld();
  await leaveAgentWorking(world, "Rewrite the parser");
  const first = lastCodex(world);
  const of = { threadId: AGENT_ID, turnId: "agent-turn" };
  const form = { ...of, serverName: "one", mode: "form", message: "Which account?", requestedSchema: {} };
  first.emit({
    ...notice("item/commandExecution/requestApproval", { ...of, command: "rm -r build" }),
    id: 71,
  });
  first.emit({ ...notice("mcpServer/elicitation/request", form), id: FORM_ID });
  const caller = { session: "connection-1", signal: new AbortController().signal };
  const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ask_person" } };
  const called = world.forward?.("desk", call, caller);
  const idOf = (words: string): JsonValue | undefined =>
    world.emitted.find((line) => JSON.stringify(recordField(line, "request") ?? {}).includes(words))
      ?.request_id;
  const shown = ["rm -r build", "Which account?", "ask_person"];
  await waitUntil(() => shown.every((words) => idOf(words) !== undefined), "all three shown");

  await ask(world, setServers({ desk: DESK }));
  answer(world, await questionAfter(world), "Restart now");
  await restarted(world);
  expect(await called).toBeUndefined();
  expect(shown.map((words) => timesWithdrawn(world, idOf(words)))).toEqual([1, 1, 1]);
  expect(first.replies.map(({ id }) => id)).toEqual([APPROVAL_ID, FORM_ID]);
  // What Desktop still says of them reaches nobody.
  for (const words of shown) {
    const response = wireObject([
      ["subtype", "success"],
      ["request_id", idOf(words)],
      ["response", { behavior: "allow", updatedInput: {} }],
    ]);
    world.stdin.push({ type: "control_response", response });
  }
  await ask(world, { subtype: "mcp_status" });
  expect(first.replies).toHaveLength(2);
  expect(lastCodex(world).replies).toEqual([]);
  await closeWorld(world);
});
