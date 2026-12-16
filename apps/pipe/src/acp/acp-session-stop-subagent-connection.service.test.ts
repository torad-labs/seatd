import { expect, test } from "bun:test";
import { type FakeAgy, findControlReply, taskRowId, updateEnvelope } from "./_acp-fake.ts";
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
import type { AcpAnswer, AcpConnection, JsonRecord } from "./acp.types.ts";
import { createAcpChannel } from "./acp-channel.adapter.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * A Desktop `stop_task` of a subagent is answered once, and never as stopped for an `agy` that was not asked: a stop
 * waiting for the subagent's conversation when the connection is replaced is given up, and a cancel that cannot be
 * written is not a stop.
 */

const SUBAGENT_CALL = "sub-1";
const SUBAGENT_CONVERSATION = "22222222-2222-4222-8222-222222222222";

function subagentSpawn(): JsonRecord {
  return updateEnvelope({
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
  readonly oldTurn: PromiseWithResolvers<AcpAnswer>;
  readonly nextTurn: PromiseWithResolvers<AcpAnswer>;
}

/** A subagent spawned and stopped before `agy` named its conversation: the stop waits, and has been read. */
async function waitingSubagentStop(): Promise<SubagentStop> {
  const oldTurn = Promise.withResolvers<AcpAnswer>();
  const nextTurn = Promise.withResolvers<AcpAnswer>();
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

/** A real channel on a synthetic pipe: either operation can remain pending after Desktop asks for Stop. */
function blockedNotification(stage: string): {
  readonly send: NonNullable<AcpConnection["notifyFlushed"]>;
  readonly attempted: Promise<void>;
  readonly pending: PromiseWithResolvers<number>;
  close(): Promise<void>;
} {
  const attempted = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<number>();
  const writeOrFlush = (operation: string): number | Promise<number> => {
    if (stage !== operation) {
      return 1;
    }
    attempted.resolve();
    return pending.promise;
  };
  const output = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>();
  const exit = Promise.withResolvers<number>();
  const transport = createAcpChannel({
    stdin: {
      write: () => writeOrFlush("write"),
      flush: () => writeOrFlush("flush"),
      end: (): number => 0,
    },
    stdout: output.readable,
    stderr: new Blob([]).stream(),
    exited: exit.promise,
    exitCode: null,
    signalCode: null,
    kill: (): void => exit.resolve(0),
  });
  const { notifyFlushed } = transport;
  if (notifyFlushed === undefined) {
    throw new Error("expected an ACP notification writer");
  }
  return {
    send: async (method: string, params: JsonRecord): Promise<boolean> => {
      if (stage === "notification") {
        attempted.resolve();
        await pending.promise;
        return true;
      }
      return await notifyFlushed(method, params);
    },
    attempted: attempted.promise,
    pending,
    close: async (): Promise<void> => {
      pending.resolve(0);
      await output.writable.close();
      transport.close();
    },
  };
}

function cancellationError(stage: string, rejection: string): string {
  if (stage === "notification") {
    return rejection;
  }
  return "stop_task: could not send the subagent cancellation request";
}

test.each(["write", "flush", "notification"])(
  "an asynchronous %s rejection answers deferred Stop once, without ending the task",
  async (stage) => {
    const turn = Promise.withResolvers<AcpAnswer>();
    const agent = openingAgy({ updates: [subagentSpawn()], end: turn.promise });
    const sink = blockedNotification(stage);
    const unwritable: FakeAgy = {
      ...agent,
      connection: { ...agent.connection, notifyFlushed: sink.send },
    };
    const watch = createFakeSubagentWatch();
    const session = sessionOver([unwritable], watch.port);
    const { emitted } = session.harness;
    try {
      session.say("Review it");
      await waitUntil(() => emitted.some((line) => line.subtype === "task_started"), "the subagent");
      const row = taskRowId(emitted, SUBAGENT_CALL);
      session.ask(stopLine("stop-sub", row));
      session.ask(stopLine("stop-after", "nothing-here"));
      await waitUntil(() => findControlReply(emitted, "stop-after") !== undefined);
      agent.emit(
        updateEnvelope({
          sessionUpdate: "tool_call_update",
          toolCallId: SUBAGENT_CALL,
          rawOutput: { conversationId: SUBAGENT_CONVERSATION },
          status: "in_progress",
        }),
      );
      await sink.attempted;
      expect(repliesTo(emitted, "stop-sub")).toEqual([]);
      const rejection = "cancellation delivery failed";
      sink.pending.reject(Object.assign(new Error(rejection), { code: "EPIPE" }));
      await waitUntil(() => findControlReply(emitted, "stop-sub") !== undefined);
      expect(repliesTo(emitted, "stop-sub")).toHaveLength(1);
      expect(findControlReply(emitted, "stop-sub")).toMatchObject({
        response: { subtype: "error", error: cancellationError(stage, rejection) },
      });
      expect(endsOf(emitted, row)).toEqual([]);
    } finally {
      await sink.close();
      turn.resolve({ kind: "result", result: { stopReason: "end_turn" } });
      await session.finish();
    }
  },
);

function resumedSubagent(end: Promise<AcpAnswer>): FakeAgy {
  return openingAgy({
    updates: [
      subagentSpawn(),
      updateEnvelope({
        sessionUpdate: "tool_call_update",
        toolCallId: SUBAGENT_CALL,
        status: "in_progress",
        title: "Review in progress",
        rawOutput: { conversationId: SUBAGENT_CONVERSATION },
      }),
    ],
    end,
  });
}

function latestDrawerFrames(emitted: readonly JsonRecord[]): JsonRecord {
  return {
    snapshot: emitted.findLast((line) => line.subtype === "background_tasks_changed"),
    progress: emitted.findLast((line) => line.subtype === "task_progress"),
  };
}

test("after reconnect only the new row can stop a subagent whose ACP call id was reused", async () => {
  const firstTurn = Promise.withResolvers<AcpAnswer>();
  const secondTurn = Promise.withResolvers<AcpAnswer>();
  const old = openingAgy({ updates: [subagentSpawn()], end: firstTurn.promise });
  const resumed = resumedSubagent(secondTurn.promise);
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
    await waitUntil(() => emitted.some((line) => line.subtype === "task_progress"));
    const fresh = taskRowId(emitted, SUBAGENT_CALL);
    expect(latestDrawerFrames(emitted)).toMatchObject({
      snapshot: { tasks: [wireObject([["task_id", fresh]])] },
      progress: wireObject([
        ["task_id", fresh],
        ["tool_use_id", SUBAGENT_CALL],
      ]),
    });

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
      updateEnvelope({ sessionUpdate: "tool_call_update", toolCallId: SUBAGENT_CALL, status: "failed" }),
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
