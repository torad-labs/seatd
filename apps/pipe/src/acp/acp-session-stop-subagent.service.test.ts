import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
  taskRowId,
  updateEnvelope,
} from "./_acp-fake.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { STOP_NOT_CONFIRMED, UNCONFIRMED_AT_ONCE_MS } from "./_acp-stop-connection-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Desktop's `stop_task` of a subagent whose conversation `agy` has named. Desktop ends the row the moment it is told
 * success, so success is said only once `agy` told that subagent's end. A cancel that was only asked for is answered
 * as not confirmed: the row is listed again at once, and ends once, when `agy` says so. `agy`'s side of the wire and
 * its transcript are the fakes at the edge.
 */

const CALL = "sub-1";
const CONVERSATION = "33333333-3333-4333-8333-333333333333";
const PROMPT = "Review the unreleased pricing plan";
/** A stop given this long always hears an end `agy` tells, and answers as soon as it has. */
const UNTIL_TOLD_MS = 60_000;

/** `agy` spawns the subagent and names its conversation, as its spawn's own result does. */
function namedSpawn(): readonly JsonRecord[] {
  return [
    updateEnvelope({
      sessionUpdate: "tool_call",
      toolCallId: CALL,
      name: "invoke_subagent",
      title: "Reviewer",
      kind: "other",
      rawInput: wireObject([
        ["Prompt", PROMPT],
        ["Role", "Reviewer"],
        ["TypeName", "research"],
      ]),
    }),
    updateEnvelope({
      sessionUpdate: "tool_call_update",
      toolCallId: CALL,
      status: "in_progress",
      title: "Review in progress",
      rawOutput: { conversationId: CONVERSATION },
    }),
  ];
}

interface Scene {
  readonly emitted: readonly JsonRecord[];
  readonly logs: readonly string[];
  /** The subagent's row, as Desktop was shown it. */
  readonly row: string;
  /** Desktop presses Stop on the row `taskId`, the subagent's unless another is named. */
  press(requestId: string, taskId?: string): void;
  /** Desktop's control request, as given. */
  ask(requestId: string, request: JsonRecord): void;
  /** `agy`'s transcript says the subagent's conversation ended, and how. */
  tell(status: "completed" | "failed"): void;
  cancels(): readonly unknown[];
  ends(): readonly unknown[];
  finish(): Promise<void>;
}

function servingAgy(turnEnd: Promise<AcpAnswer>): FakeAgy {
  return createFakeAgy(async (method, _params, self) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      for (const update of namedSpawn()) {
        self.emit(update);
      }
      return await turnEnd;
    }
    return { kind: "result", result: {} };
  });
}

/** A session whose one subagent runs in a conversation `agy` has named, its stops waiting `stopConfirmMs`. */
async function namedSubagent(stopConfirmMs: number): Promise<Scene> {
  const turnEnd = Promise.withResolvers<AcpAnswer>();
  const agy = servingAgy(turnEnd.promise);
  const transcript = createFakeWakeupWatch();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    wakeupWatch: transcript.port,
  });
  const logs: string[] = [];
  const log = (line: string): void => {
    logs.push(line);
  };
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, stopConfirmMs, log }, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Have it reviewed" } });
  const { emitted } = harness;
  await waitUntil(() => emitted.some((line) => line.subtype === "task_progress"), "the named subagent");
  const row = taskRowId(emitted, CALL);
  const ask = (requestId: string, request: JsonRecord): void => stdin.push(controlLine(requestId, request));
  return {
    emitted,
    logs,
    row,
    ask,
    press: (requestId: string, taskId = row): void =>
      ask(
        requestId,
        wireObject([
          ["subtype", "stop_task"],
          ["task_id", taskId],
        ]),
      ),
    tell: (status: "completed" | "failed"): void =>
      transcript.emit({
        kind: "wakeup_message",
        sender: CONVERSATION,
        taskId: undefined,
        status,
        summary: "The review is over.",
      }),
    cancels: (): readonly unknown[] =>
      agy.calls.filter((call) => call.method === "session/cancel").map((call) => call.params.sessionId),
    ends: (): readonly unknown[] =>
      emitted
        .filter((line) => line.subtype === "task_notification" && line.task_id === row)
        .map((line) => line.status),
    finish: async (): Promise<void> => {
      turnEnd.resolve({ kind: "result", result: { stopReason: "end_turn" } });
      stdin.end();
      await running;
    },
  };
}

/** The id a reply carries of the request it answers. */
function requestIdOf(requestId: string): JsonRecord {
  return wireObject([["request_id", requestId]]);
}

async function replyTo(scene: Scene, requestId: string): Promise<JsonRecord> {
  await waitUntil(
    () => findControlReply(scene.emitted, requestId) !== undefined,
    `the reply to ${requestId}`,
  );
  return recordField(findControlReply(scene.emitted, requestId), "response") ?? {};
}

/** The rows listed to Desktop in the frame written right after the reply to `requestId`; none when it is no list. */
function listedAfter(scene: Scene, requestId: string): readonly unknown[] | undefined {
  const reply = findControlReply(scene.emitted, requestId);
  if (reply === undefined) {
    return undefined;
  }
  const next = scene.emitted[scene.emitted.indexOf(reply) + 1];
  if (next?.subtype !== "background_tasks_changed") {
    return undefined;
  }
  return arrayField(next, "tasks")
    .filter(isJsonRecord)
    .map((task) => task.task_id);
}

function stopLogs(scene: Scene): readonly string[] {
  return scene.logs.filter((line) => line.startsWith("seatd-pipe: stop_task "));
}

test.each(["failed", "completed"] as const)(
  "a subagent stop succeeds only once agy has told the subagent's end (%s), and that end is the stop",
  async (told) => {
    const scene = await namedSubagent(UNTIL_TOLD_MS);
    try {
      scene.press("stop-1");
      await waitUntil(() => scene.cancels().length > 0, "the cancel");
      // A second request is answered while the first waits: nothing is said of a cancel that was only asked for.
      scene.press("after", "nothing-here");
      await replyTo(scene, "after");
      expect(findControlReply(scene.emitted, "stop-1")).toBeUndefined();
      expect(scene.ends()).toEqual([]);

      scene.tell(told);
      const reply = await replyTo(scene, "stop-1");
      expect(reply).toEqual({ subtype: "success", response: {}, ...requestIdOf("stop-1") });
      expect(scene.cancels()).toEqual([CONVERSATION]);
      expect(scene.ends()).toEqual(["stopped"]);
      // Desktop ends the row on success: the row's own end was written first.
      const end = scene.emitted.findIndex((line) => line.subtype === "task_notification");
      expect(end).toBeLessThan(scene.emitted.findIndex((line) => recordField(line, "response") === reply));
      expect(stopLogs(scene)).toContain(
        `seatd-pipe: stop_task answered (request=stop-1 generation=unknown task=${CALL} owner=subagent outcome=stopped reply=ok)`,
      );
    } finally {
      await scene.finish();
    }
  },
);

test.each([
  { told: "failed", end: "stopped" },
  { told: "completed", end: "completed" },
] as const)(
  "a subagent agy has not ended when the wait runs out is not called stopped: it is listed again at once, and ends once when agy says it $told",
  async ({ told, end }) => {
    const scene = await namedSubagent(UNCONFIRMED_AT_ONCE_MS);
    try {
      scene.press("stop-1");
      expect(await replyTo(scene, "stop-1")).toEqual({
        subtype: "error",
        ...requestIdOf("stop-1"),
        error: STOP_NOT_CONFIRMED,
      });
      expect(listedAfter(scene, "stop-1")).toEqual([scene.row]);
      expect(scene.cancels()).toEqual([CONVERSATION]);
      expect(scene.ends()).toEqual([]);

      scene.tell(told);
      await waitUntil(() => scene.ends().length > 0, "the subagent's end");
      scene.tell(told);
      expect(scene.ends()).toEqual([end]);
      await waitUntil(() => stopLogs(scene).length > 1, "the late end's line");
      expect(stopLogs(scene)).toEqual([
        `seatd-pipe: stop_task answered (request=stop-1 generation=unknown task=${CALL} owner=subagent outcome=pending reply=error)`,
        `seatd-pipe: stop_task settled (request=stop-1 generation=unknown task=${CALL} owner=subagent outcome=told_ended)`,
      ]);
      // What the subagent was asked is in no line of the log.
      expect(scene.logs.join("\n")).not.toContain(PROMPT);
    } finally {
      await scene.finish();
    }
  },
);

test("a second Stop of a subagent whose end is still waited for joins the wait: one cancel is sent, and both are answered alike", async () => {
  const scene = await namedSubagent(UNTIL_TOLD_MS);
  try {
    scene.press("stop-1");
    await waitUntil(() => scene.cancels().length > 0, "the cancel");
    scene.press("stop-2");
    scene.press("after", "nothing-here");
    await replyTo(scene, "after");
    expect(scene.cancels()).toEqual([CONVERSATION]);

    scene.tell("failed");
    expect(await replyTo(scene, "stop-1")).toMatchObject({ subtype: "success" });
    expect(await replyTo(scene, "stop-2")).toMatchObject({ subtype: "success" });
    expect(scene.cancels()).toEqual([CONVERSATION]);
    expect(scene.ends()).toEqual(["stopped"]);
  } finally {
    await scene.finish();
  }
});

test("a Stop pressed again after the wait ran out asks agy again, and still says nothing has ended", async () => {
  const scene = await namedSubagent(UNCONFIRMED_AT_ONCE_MS);
  try {
    scene.press("stop-1");
    expect(await replyTo(scene, "stop-1")).toMatchObject({ subtype: "error", error: STOP_NOT_CONFIRMED });
    scene.press("stop-2");
    expect(await replyTo(scene, "stop-2")).toMatchObject({ subtype: "error", error: STOP_NOT_CONFIRMED });
    expect(listedAfter(scene, "stop-2")).toEqual([scene.row]);
    expect(scene.cancels()).toEqual([CONVERSATION, CONVERSATION]);
    expect(scene.ends()).toEqual([]);
  } finally {
    await scene.finish();
  }
});

test("a Stop that names no running row is refused with no code, and no row is listed for it", async () => {
  const scene = await namedSubagent(UNCONFIRMED_AT_ONCE_MS);
  try {
    scene.press("stop-none", "nothing-here");
    expect(await replyTo(scene, "stop-none")).toEqual({
      subtype: "error",
      ...requestIdOf("stop-none"),
      error: "stop_task: no running task nothing-here",
    });
    scene.ask("stop-unnamed", { subtype: "stop_task" });
    expect(await replyTo(scene, "stop-unnamed")).toEqual({
      subtype: "error",
      ...requestIdOf("stop-unnamed"),
      error: "stop_task: task_id must be a string",
    });
    expect(listedAfter(scene, "stop-none")).toBeUndefined();
    expect(listedAfter(scene, "stop-unnamed")).toBeUndefined();
    expect(scene.cancels()).toEqual([]);
    expect(stopLogs(scene)).toEqual([
      "seatd-pipe: stop_task answered (request=stop-none generation=unknown task=none owner=none outcome=not_found reply=error)",
      "seatd-pipe: stop_task answered (request=stop-unnamed generation=unknown task=none owner=none outcome=malformed reply=error)",
    ]);
  } finally {
    await scene.finish();
  }
});
