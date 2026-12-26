import { expect, test } from "bun:test";
import { runAgyDesktop } from "../stream-v2/pipe-agy-desktop.service.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  type SessionHarness,
  taskRowId,
} from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { createFakeSubagentWatch, type FakeSubagentControl } from "./_acp-fake-stores.ts";
import { STOP_NOT_CONFIRMED, UNCONFIRMED_AT_ONCE_MS } from "./_acp-stop-connection-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord, SubagentWatchPort } from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { wireObject } from "./acp-json.policy.ts";
import { createSubagentWatchPort } from "./acp-subagent-watch.adapter.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * Desktop's `stop_task` of a subagent `agy` has spawned but not yet named the conversation of. Nothing can be
 * cancelled until the conversation is known, so the stop is made only when it is. Once nothing looks for it any more the
 * stop is answered as waiting for `agy` to name it, and is kept until it does or the subagent ends. A cancel that was sent is still only a request: with no end told by `agy` the stop says it
 * is not confirmed (`acp-session-stop-subagent.service.test.ts` holds what follows a cancel).
 */

const SUB_CONVERSATION = "11111111-1111-4111-8111-111111111111";

const WAITING = "stop_task: agy has not named this subagent yet, and it is stopped as soon as agy does";

/** `agy` answers the spawn before it names the conversation the subagent runs in. */
const SPAWN_ANSWERED = updateOf({
  sessionUpdate: "tool_call_update",
  toolCallId: "sub-early",
  status: "completed",
  content: [],
});

function subagentSpawn(isAnswered: boolean): readonly AgyNews[] {
  const spawn = [
    updateOf({
      sessionUpdate: "tool_call",
      toolCallId: "sub-early",
      name: "invoke_subagent",
      title: "Reviewer",
      kind: "other",
      rawInput: wireObject([
        ["Prompt", "Early spawn"],
        ["Role", "Reviewer"],
        ["TypeName", "research"],
      ]),
    }),
  ];
  if (isAnswered) {
    spawn.push(SPAWN_ANSWERED);
  }
  return spawn;
}

function stoppedTasks(emitted: readonly JsonRecord[], taskId: string): readonly unknown[] {
  return emitted
    .filter((line) => line.subtype === "task_notification" && line.tool_use_id === taskId)
    .map((line) => line.status);
}

function stopLine(requestId: string, taskId: string): JsonRecord {
  return controlLine(
    requestId,
    wireObject([
      ["subtype", "stop_task"],
      ["task_id", taskId],
    ]),
  );
}

interface EarlyStop {
  readonly harness: SessionHarness;
  readonly subWatch: FakeSubagentControl;
  readonly agy: FakeAgy;
  /** Desktop asks again for the subagent to be stopped. */
  stop(requestId: string): void;
  cancels(): readonly unknown[];
  end(): Promise<void>;
}

/** A subagent spawned and stopped before `agy` named its conversation, with the stop known to have been read. */
async function earlyStop(spawn = { isAnswered: true }, watchPort?: SubagentWatchPort): Promise<EarlyStop> {
  const gate = Promise.withResolvers<AgentAnswer>();
  const agy = createFakeAgy(async (method, _params, self) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      for (const update of subagentSpawn(spawn.isAnswered)) {
        self.emit(update);
      }
      return await gate.promise;
    }
    return { kind: "result", result: {} };
  });
  const subWatch = createFakeSubagentWatch();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    subagentWatch: watchPort ?? subWatch.port,
  });
  const stdin = createLineStream();
  const running = runAgyDesktop({ ...harness.deps, stopConfirmMs: UNCONFIRMED_AT_ONCE_MS }, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Spawn it" } });
  await waitUntil(() => harness.emitted.some((line) => line.subtype === "task_started"));
  const rowId = taskRowId(harness.emitted, "sub-early");
  stdin.push(stopLine("stop-early", rowId));
  stdin.push(stopLine("stop-after", "nothing-here"));
  // Requests are answered in order, so the stop before this one has been read.
  await waitUntil(() => findControlReply(harness.emitted, "stop-after") !== undefined);
  return {
    harness,
    subWatch,
    agy,
    stop: (requestId: string): void => stdin.push(stopLine(requestId, rowId)),
    cancels: (): readonly unknown[] =>
      agy.calls.filter((call) => call.method === "stopSubagent").map((call) => call.params.sessionId),
    end: async (): Promise<void> => {
      gate.resolve({ kind: "result", result: { stopReason: "end_turn" } });
      stdin.end();
      await running;
    },
  };
}

test("a transcript match cannot authorize a pending stop; an acknowledgement from the actual spawn can", async () => {
  const { harness, agy, subWatch, cancels, stop, end } = await earlyStop();
  expect(findControlReply(harness.emitted, "stop-early")).toBeUndefined();
  expect(cancels()).toEqual([]);
  expect(stoppedTasks(harness.emitted, "sub-early")).toEqual([]);

  subWatch.discover("sub-early", "22222222-2222-4222-8222-222222222222");
  expect(cancels()).toEqual([]);
  expect(findControlReply(harness.emitted, "stop-early")).toMatchObject({ response: { subtype: "error" } });
  agy.emit(
    updateOf({
      sessionUpdate: "tool_call_update",
      toolCallId: "sub-early",
      rawOutput: { conversationId: SUB_CONVERSATION },
      status: "in_progress",
    }),
  );
  agy.emit(
    updateOf({
      sessionUpdate: "tool_call",
      toolCallId: "cmd",
      name: "run_command",
      kind: "execute",
      title: "Read",
    }),
  );
  agy.emit(
    updateOf({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd",
      status: "completed",
      rawOutput: { conversationId: SUB_CONVERSATION },
    }),
  );
  await waitUntil(() => stoppedTasks(harness.emitted, "cmd").includes("completed"));
  // The stop pressed before the name is made now, with no second press, and is not answered twice.
  await waitUntil(() => cancels().length > 0, "the kept stop made");
  expect(cancels()).toEqual([SUB_CONVERSATION]);
  expect(harness.emitted.filter((line) => findControlReply([line], "stop-early") !== undefined)).toHaveLength(
    1,
  );
  stop("stop-bound");
  await waitUntil(() => findControlReply(harness.emitted, "stop-bound") !== undefined);
  expect(new Set(cancels())).toEqual(new Set([SUB_CONVERSATION]));
  expect(findControlReply(harness.emitted, "stop-bound")).toMatchObject({
    response: { subtype: "error", error: STOP_NOT_CONFIRMED },
  });
  expect(stoppedTasks(harness.emitted, "sub-early")).toEqual([]);
  await end();
});

test.each([true, false])(
  "a stop is answered as waiting for the name when the search for the subagent's conversation gives up (its call answered: %p)",
  async (isAnswered) => {
    const { harness, subWatch, cancels, end } = await earlyStop({ isAnswered });
    expect(findControlReply(harness.emitted, "stop-early")).toBeUndefined();
    subWatch.timeout("sub-early");
    await waitUntil(() => findControlReply(harness.emitted, "stop-early") !== undefined);

    expect(findControlReply(harness.emitted, "stop-early")).toMatchObject({
      response: { subtype: "error", error: WAITING },
    });
    expect(cancels()).toEqual([]);
    expect(stoppedTasks(harness.emitted, "sub-early")).toEqual([]);
    await end();
    expect(stoppedTasks(harness.emitted, "sub-early")).not.toContain("stopped");
  },
);

test("a subagent whose call fails in the update that names its conversation is not cancelled or called stopped", async () => {
  const { harness, agy, cancels, end } = await earlyStop({ isAnswered: false });
  agy.emit(
    updateOf({
      sessionUpdate: "tool_call_update",
      toolCallId: "sub-early",
      status: "failed",
      rawOutput: { conversationId: SUB_CONVERSATION },
      content: [{ type: "content", content: { type: "text", text: "The subagent could not start" } }],
    }),
  );
  await waitUntil(() => findControlReply(harness.emitted, "stop-early") !== undefined);

  expect(findControlReply(harness.emitted, "stop-early")).toMatchObject({
    response: { subtype: "error", error: "stop_task: the subagent is no longer running" },
  });
  expect(cancels()).toEqual([]);
  expect(stoppedTasks(harness.emitted, "sub-early")).toEqual(["failed"]);
  await end();
});

test("a stop asked once nothing looks for the subagent's conversation any more is answered at once, as waiting for the name", async () => {
  const { harness, subWatch, cancels, stop, end } = await earlyStop({ isAnswered: false });
  subWatch.timeout("sub-early");
  stop("stop-late");
  await waitUntil(() => findControlReply(harness.emitted, "stop-late") !== undefined);

  expect(findControlReply(harness.emitted, "stop-late")).toMatchObject({
    response: { subtype: "error", error: WAITING },
  });
  expect(cancels()).toEqual([]);
  await end();
});

test("a subagent whose conversation search gave up is still running: its watcher is kept, and the name that comes later is bound and stopped", async () => {
  const { harness, agy, subWatch, cancels, stop, end } = await earlyStop();
  subWatch.timeout("sub-early");
  await waitUntil(() => findControlReply(harness.emitted, "stop-early") !== undefined);
  expect(stoppedTasks(harness.emitted, "sub-early")).toEqual([]);
  expect(subWatch.isStopped("sub-early")).toBe(false);

  agy.emit(
    updateOf({
      sessionUpdate: "tool_call_update",
      toolCallId: "sub-early",
      rawOutput: { conversationId: SUB_CONVERSATION },
      status: "in_progress",
    }),
  );
  await waitUntil(() => subWatch.boundId("sub-early") === SUB_CONVERSATION, "the late name bound");
  await waitUntil(() => cancels().length > 0, "the kept stop made");
  expect(cancels()).toEqual([SUB_CONVERSATION]);
  stop("stop-late-named");
  await waitUntil(() => findControlReply(harness.emitted, "stop-late-named") !== undefined);
  expect(findControlReply(harness.emitted, "stop-late-named")).toMatchObject({
    response: { subtype: "error", error: STOP_NOT_CONFIRMED },
  });
  expect(new Set(cancels())).toEqual(new Set([SUB_CONVERSATION]));
  expect(stoppedTasks(harness.emitted, "sub-early")).not.toContain("completed");
  await end();
});

const SEARCH_TIMEOUT_MS = 100;

test("where no agy file can be found, a stop for a subagent no one names is answered once as waiting for the name, though nothing can look for it", async () => {
  // The real port over an agy with no home: its watcher can find nothing, and no spawn result names one.
  const reader = createTranslatorAgyState(undefined);
  const port = createSubagentWatchPort(reader, { discoveryTimeoutMs: SEARCH_TIMEOUT_MS });
  const { harness, cancels, end } = await earlyStop({ isAnswered: false }, port);
  await waitUntil(() => findControlReply(harness.emitted, "stop-early") !== undefined, "the stop's answer");
  await end();

  const answers = harness.emitted.filter((line) => findControlReply([line], "stop-early") !== undefined);
  expect(answers).toHaveLength(1);
  expect(findControlReply(harness.emitted, "stop-early")).toMatchObject({
    response: { subtype: "error", error: WAITING },
  });
  expect(cancels()).toEqual([]);
});
