import { expect, test } from "bun:test";
import { findControlReply, taskRowId } from "./_acp-fake.ts";
import { type FakeAgy, updateOf } from "./_acp-fake-connection.ts";
import { createFakeSubagentWatch, type FakeSubagentControl } from "./_acp-fake-stores.ts";
import {
  cancelsOf,
  endsOf,
  openingAgy,
  type Replaced,
  repliesTo,
  resultsOf,
  STOP_NOT_CONFIRMED,
  sessionOver,
  stopLine,
} from "./_acp-stop-connection-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, wireObject } from "./acp-json.policy.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * A Desktop `stop_task` of a subagent is answered once, and never as stopped for an `agy` that was not asked: a stop
 * waiting for the subagent's conversation when the connection is replaced is given up, and `agy` running no subagent in
 * that conversation is not a stop.
 */

const SUBAGENT_CALL = "sub-1";
const SUBAGENT_CONVERSATION = "22222222-2222-4222-8222-222222222222";

function subagentSpawn(): AgyNews {
  return updateOf({
    sessionUpdate: "tool_call",
    toolCallId: SUBAGENT_CALL,
    name: "invoke_subagent",
    title: "Reviewer",
    kind: "other",
    rawInput: wireObject([
      ["Prompt", "Review"],
      ["Role", "Reviewer"],
      ["TypeName", "research"],
    ]),
  });
}

interface SubagentStop {
  readonly session: Replaced;
  readonly watch: FakeSubagentControl;
  readonly old: FakeAgy;
  readonly next: FakeAgy;
  readonly oldTurn: PromiseWithResolvers<AgentAnswer>;
  readonly nextTurn: PromiseWithResolvers<AgentAnswer>;
}

/** A subagent spawned and stopped before `agy` named its conversation: the stop waits, and has been read. */
async function waitingSubagentStop(): Promise<SubagentStop> {
  const oldTurn = Promise.withResolvers<AgentAnswer>();
  const nextTurn = Promise.withResolvers<AgentAnswer>();
  const old = openingAgy({ updates: [subagentSpawn()], end: oldTurn.promise });
  const next = openingAgy({ updates: [subagentSpawn()], end: nextTurn.promise });
  const watch = createFakeSubagentWatch();
  const session = sessionOver([old, next], watch.port);
  session.say("Review it");
  await waitUntil(
    () => session.harness.emitted.some((line) => line.subtype === "task_started"),
    "the subagent",
  );
  session.ask(stopLine("stop-sub", taskRowId(session.harness.emitted, SUBAGENT_CALL)));
  session.ask(stopLine("stop-after", "nothing-here"));
  await waitUntil(
    () => findControlReply(session.harness.emitted, "stop-after") !== undefined,
    "the stop having been read",
  );
  return { session, watch, old, next, oldTurn, nextTurn };
}

test("a subagent stop waiting for its conversation when the connection is replaced is answered once as not stopped, and cancels nothing in the new one", async () => {
  const { session, watch, old, next, oldTurn, nextTurn } = await waitingSubagentStop();
  const { emitted } = session.harness;

  old.closeIncoming();
  oldTurn.resolve({ kind: "ended" });
  await waitUntil(() => resultsOf(emitted) === 1, "the dead turn's end");
  session.say("Review it again");
  await waitUntil(
    () => emitted.filter((line) => line.subtype === "task_started").length === 2,
    "the new subagent",
  );
  // The conversation is named after the connection it was asked on is gone, for a call of the same id in the new one.
  watch.discover(SUBAGENT_CALL, SUBAGENT_CONVERSATION);
  nextTurn.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => resultsOf(emitted) === 2, "the second turn's end");
  await session.finish();

  expect(repliesTo(emitted, "stop-sub")).toHaveLength(1);
  expect(findControlReply(emitted, "stop-sub")).toMatchObject({ response: { subtype: "error" } });
  expect(cancelsOf(old)).toEqual([]);
  expect(cancelsOf(next)).toEqual([]);
  expect(endsOf(emitted, taskRowId(emitted, SUBAGENT_CALL))).not.toContain("stopped");
});

/** `agy` names the conversation of the subagent it spawned, as the spawn's own result does. */
function spawnNamed(): AgyNews {
  return updateOf({
    sessionUpdate: "tool_call_update",
    toolCallId: SUBAGENT_CALL,
    status: "completed",
    rawOutput: `Created the following subagent:\n{"conversationId":"${SUBAGENT_CONVERSATION}"}`,
  });
}

test("a deferred Stop of a subagent agy no longer runs is answered once as an error, without ending the task", async () => {
  const turn = Promise.withResolvers<AgentAnswer>();
  const agent = openingAgy({ updates: [subagentSpawn()], end: turn.promise });
  const running: FakeAgy = {
    ...agent,
    connection: { ...agent.connection, stopSubagent: (): boolean => false },
  };
  const session = sessionOver([running], createFakeSubagentWatch().port);
  const { emitted } = session.harness;
  try {
    session.say("Review it");
    await waitUntil(() => emitted.some((line) => line.subtype === "task_started"), "the subagent");
    const row = taskRowId(emitted, SUBAGENT_CALL);
    session.ask(stopLine("stop-sub", row));
    session.ask(stopLine("stop-after", "nothing-here"));
    await waitUntil(() => findControlReply(emitted, "stop-after") !== undefined);
    expect(repliesTo(emitted, "stop-sub")).toEqual([]);
    agent.emit(spawnNamed());
    await waitUntil(() => findControlReply(emitted, "stop-sub") !== undefined);
    expect(repliesTo(emitted, "stop-sub")).toHaveLength(1);
    expect(findControlReply(emitted, "stop-sub")).toMatchObject({
      response: {
        subtype: "error",
        error: "stop_task: agy runs no such subagent just now, so nothing was stopped",
      },
    });
    expect(endsOf(emitted, row)).toEqual([]);
  } finally {
    turn.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    await session.finish();
  }
});

/** The rows Desktop was last told are running. */
function rowsListed(emitted: readonly JsonRecord[]): readonly unknown[] {
  const last = emitted.findLast((line) => line.subtype === "background_tasks_changed");
  return arrayField(last, "tasks")
    .filter(isJsonRecord)
    .map((task) => task.task_id);
}

test("after reconnect only the new row can stop a subagent whose call id was reused", async () => {
  const firstTurn = Promise.withResolvers<AgentAnswer>();
  const secondTurn = Promise.withResolvers<AgentAnswer>();
  const old = openingAgy({ updates: [subagentSpawn()], end: firstTurn.promise });
  const resumed = openingAgy({ updates: [subagentSpawn(), spawnNamed()], end: secondTurn.promise });
  const session = sessionOver([old, resumed]);
  const { emitted } = session.harness;
  try {
    session.say("Review");
    await waitUntil(() => emitted.some((line) => line.subtype === "task_started"));
    const stale = taskRowId(emitted, SUBAGENT_CALL);
    old.closeIncoming();
    firstTurn.resolve({ kind: "ended" });
    await waitUntil(() => resultsOf(emitted) === 1);

    session.say("Review again");
    await waitUntil(
      () => emitted.filter((line) => line.subtype === "task_started").length === 2 && resumed.isHeard(),
      "the new subagent",
    );
    const fresh = taskRowId(emitted, SUBAGENT_CALL);
    expect(rowsListed(emitted)).toEqual([fresh]);

    session.ask(stopLine("stale", stale));
    await waitUntil(() => findControlReply(emitted, "stale") !== undefined);
    expect(findControlReply(emitted, "stale")).toMatchObject({ response: { subtype: "error" } });
    expect(cancelsOf(resumed)).toEqual([]);
    expect(endsOf(emitted, fresh)).toEqual([]);
    expect(fresh).not.toBe(stale);

    session.ask(stopLine("fresh", fresh));
    await waitUntil(() => findControlReply(emitted, "fresh") !== undefined);
    // The cancel was sent to the new connection alone, and is not an end: `agy` has told none.
    expect(findControlReply(emitted, "fresh")).toMatchObject({
      response: { subtype: "error", error: STOP_NOT_CONFIRMED },
    });
    expect(cancelsOf(old)).toEqual([]);
    expect(cancelsOf(resumed)).toEqual([SUBAGENT_CONVERSATION]);
    expect(endsOf(emitted, fresh)).toEqual([]);
    resumed.emit(
      updateOf({ sessionUpdate: "tool_call_update", toolCallId: SUBAGENT_CALL, status: "cancelled" }),
    );
    await waitUntil(() => endsOf(emitted, fresh).length > 0);
    // The end `agy` tells after the cancel, short of a success, is that stop.
    expect(endsOf(emitted, fresh)).toEqual(["stopped"]);
  } finally {
    firstTurn.resolve({ kind: "ended" });
    secondTurn.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    await session.finish();
  }
});
