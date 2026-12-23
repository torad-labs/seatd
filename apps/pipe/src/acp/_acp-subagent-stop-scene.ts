import { runAgyDesktop } from "../stream-v2/pipe-agy-desktop.service.ts";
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
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, AcpConnection, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, wireObject } from "./acp-json.policy.ts";

/*
 * The scene of Desktop's `stop_task` of a subagent whose conversation `agy` has named
 * (`acp-session-stop-subagent.service.test.ts`, `acp-session-stop-subagent-report.service.test.ts`): a real session
 * in a turn that spawned one subagent. `agy`'s side of the wire and its transcript are the fakes at the edge.
 */

const CALL = "sub-1";
const CONVERSATION = "33333333-3333-4333-8333-333333333333";
const PROMPT = "Review the unreleased pricing plan";
/** A stop given this long always hears an end `agy` confirms, and answers as soon as it has. */
const UNTIL_TOLD_MS = 60_000;

/** What the subagent writes to its parent when it needs an answer to work on. */
const GUIDANCE = "Which of the two plans should I review?";
/** What the subagent is seen doing after it asked. */
const STILL_WORKING = "Reading the first plan";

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

/** What Desktop asks of the session. */
interface Asks {
  /** Desktop presses Stop on the row `taskId`, the subagent's unless another is named. */
  press(requestId: string, taskId?: string): void;
  /** Desktop's control request, as given. */
  ask(requestId: string, request: JsonRecord): void;
}

/** What `agy` does, over ACP and in the parent's transcript. */
interface Tells {
  /** `agy` confirms the subagent's end over ACP: its spawn's own call ends, cancelled or failed. */
  confirm(status: "cancelled" | "failed"): void;
  /** The subagent's conversation writes a report to the parent's transcript, marked as `agy` marks it. */
  report(status: "completed" | "failed", summary?: string): void;
  /** `agy` says over ACP what the subagent, still running, is doing. */
  works(summary: string): void;
}

/** What was seen of the stop. */
interface Seen {
  /** What Desktop was told the row is doing. */
  progress(): readonly unknown[];
  cancels(): readonly unknown[];
  ends(): readonly unknown[];
}

interface Scene extends Asks, Tells, Seen {
  readonly emitted: readonly JsonRecord[];
  readonly logs: readonly string[];
  /** The subagent's row, as Desktop was shown it. */
  readonly row: string;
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

function asksOf(push: (line: JsonRecord) => void, row: string): Asks {
  const ask = (requestId: string, request: JsonRecord): void => push(controlLine(requestId, request));
  return {
    ask,
    press: (requestId: string, taskId = row): void =>
      ask(
        requestId,
        wireObject([
          ["subtype", "stop_task"],
          ["task_id", taskId],
        ]),
      ),
  };
}

function tellsOf(agy: FakeAgy, transcript: ReturnType<typeof createFakeWakeupWatch>): Tells {
  return {
    confirm: (status: "cancelled" | "failed"): void =>
      agy.emit(updateEnvelope({ sessionUpdate: "tool_call_update", toolCallId: CALL, status })),
    report: (status: "completed" | "failed", summary = "The review is over."): void =>
      transcript.emit({ kind: "wakeup_message", sender: CONVERSATION, taskId: undefined, status, summary }),
    works: (summary: string): void =>
      agy.emit(
        updateEnvelope({
          sessionUpdate: "tool_call_update",
          toolCallId: CALL,
          status: "in_progress",
          title: summary,
        }),
      ),
  };
}

function seenOf(agy: FakeAgy, emitted: readonly JsonRecord[], row: string): Seen {
  return {
    progress: (): readonly unknown[] =>
      emitted
        .filter((line) => line.subtype === "task_progress" && line.task_id === row)
        .map((line) => line.summary),
    cancels: (): readonly unknown[] =>
      agy.calls.filter((call) => call.method === "session/cancel").map((call) => call.params.sessionId),
    ends: (): readonly unknown[] =>
      emitted
        .filter((line) => line.subtype === "task_notification" && line.task_id === row)
        .map((line) => line.status),
  };
}

/** `agy`'s pipe as a cancel is written to it: settled once the pipe has taken the whole of what was written. */
type FlushedWrite = NonNullable<AcpConnection["notifyFlushed"]>;

/** The `agy` of the scene, its cancels written to `pipe` when one is given: a pipe `agy` may not be reading. */
function agyOver(turnEnd: Promise<AcpAnswer>, pipe: FlushedWrite | undefined): FakeAgy {
  const agy = servingAgy(turnEnd);
  if (pipe === undefined) {
    return agy;
  }
  return { ...agy, connection: { ...agy.connection, notifyFlushed: pipe } };
}

/**
 * A session whose one subagent runs in a conversation `agy` has named, its stops given `stopConfirmMs`. What the
 * session writes and flushes to `agy` goes to `pipe` when one is given, and is then no call `agy` received.
 */
async function namedSubagent(stopConfirmMs: number, pipe?: FlushedWrite): Promise<Scene> {
  const turnEnd = Promise.withResolvers<AcpAnswer>();
  const agy = agyOver(turnEnd.promise, pipe);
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
  const running = runAgyDesktop({ ...harness.deps, stopConfirmMs, log }, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Have it reviewed" } });
  const { emitted } = harness;
  await waitUntil(() => emitted.some((line) => line.subtype === "task_progress"), "the named subagent");
  const row = taskRowId(emitted, CALL);
  return {
    emitted,
    logs,
    row,
    ...asksOf((line: JsonRecord): void => stdin.push(line), row),
    ...tellsOf(agy, transcript),
    ...seenOf(agy, emitted, row),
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

/** The rows Desktop was last told are running. */
function listedNow(scene: Scene): readonly unknown[] {
  const last = scene.emitted.findLast((line) => line.subtype === "background_tasks_changed");
  return arrayField(last, "tasks")
    .filter(isJsonRecord)
    .map((task) => task.task_id);
}

function stopLogs(scene: Scene): readonly string[] {
  return scene.logs.filter((line) => line.startsWith("seatd-pipe: stop_task "));
}

export {
  CALL,
  CONVERSATION,
  GUIDANCE,
  listedAfter,
  listedNow,
  namedSubagent,
  PROMPT,
  replyTo,
  requestIdOf,
  STILL_WORKING,
  stopLogs,
  UNTIL_TOLD_MS,
};
