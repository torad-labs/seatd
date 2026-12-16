import { expect, test } from "bun:test";
import {
  type AgentReply,
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
  ROSTER_SESSION_ID,
  updateEnvelope,
} from "./_acp-fake.ts";
import { framesOf } from "./_acp-model-trace.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { START_SESSION } from "./acp-launch-rules.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * What Desktop is told of a command when `agy` ends its turn while the command's call is open, as cancelled or by its
 * own word, by what became of the leave `agy` asked for it. Through the real `runAcpSession`, in the session model's
 * world (`_acp-session-model.ts`): Desktop's message, `agy`'s `session/request_permission` for a command, Desktop's
 * answer to that card or none, and `agy` ending the prompt. A command never given leave was never run. Cancellation
 * tells Desktop the row stopped; otherwise Desktop infers that from the result, without a task notification. A
 * command given leave may be running, so its row is told no end and is listed, and the list is sent before the
 * turn's result: at a result Desktop takes every row it was not told is in the background for stopped, and from then
 * on shows as running only what the last list names.
 *
 * The same holds of leave the translator answers itself, with no card: by the permission mode, or by a rule that
 * denies a place. Those runs are scripted, since `agy` announces the call before it asks leave for it, which is what
 * gives a call answered with no card a row at all.
 */

/** Desktop sends a message, and `agy` asks leave to run a command of that turn. */
const ASKED: readonly ModelOp[] = [
  { kind: "user" },
  { kind: "ask", method: "session/request_permission", isIdReused: false },
];
/** `agy` ends the prompt it runs as cancelled. */
const INTERRUPTED: ModelOp = { kind: "finish", end: "cancelled" };
/** `agy` ends the prompt it runs by its own word. */
const ENDED: ModelOp = { kind: "finish", end: "end_turn" };

/** Desktop answers the one card open. */
function answered(isAllowed: boolean): ModelOp {
  return { kind: "answer", pick: 0, isAllowed };
}

interface Told {
  /** The command's row, as Desktop was shown it. */
  readonly row: string | undefined;
  /** Each end the row was told. */
  readonly ends: readonly unknown[];
  /** Each list of running rows Desktop was sent, by its rows. */
  readonly lists: readonly (readonly unknown[])[];
}

/** What `frames` told Desktop of the run's one command. */
function toldOf(frames: readonly JsonRecord[]): Told {
  const row = stringField(
    frames.find((frame) => frame.subtype === "task_started"),
    "task_id",
  );
  return {
    row,
    ends: frames
      .filter((frame) => frame.subtype === "task_notification" && frame.task_id === row)
      .map((frame) => frame.status),
    lists: frames
      .filter((frame) => frame.subtype === "background_tasks_changed")
      .map((frame) =>
        arrayField(frame, "tasks")
          .filter(isJsonRecord)
          .map((task) => task.task_id),
      ),
  };
}

/** The frames Desktop was sent until the first turn's result, that result among them. */
function untilResult(frames: readonly JsonRecord[]): readonly JsonRecord[] {
  return frames.slice(0, frames.findIndex((frame) => frame.type === "result") + 1);
}

/** The lists of running rows and the turns' results Desktop was sent, in the order it was sent them. */
function listsAndResults(frames: readonly JsonRecord[]): readonly string[] {
  const sent: string[] = [];
  for (const frame of frames) {
    if (frame.subtype === "background_tasks_changed") {
      sent.push("list");
    } else if (frame.type === "result") {
      sent.push("result");
    }
  }
  return sent;
}

interface PermissionEnd {
  readonly when: string;
  readonly ops: readonly ModelOp[];
  readonly notifications: readonly string[];
}

/** With no finish operation the model closes Desktop's input and lets the agent finish the prompt. */
const PERMISSION_ENDS: readonly PermissionEnd[] = [
  { when: "agy cancels the turn", ops: [INTERRUPTED], notifications: ["stopped"] },
  { when: "agy ends the turn", ops: [ENDED], notifications: [] },
  { when: "the prompt fails", ops: [{ kind: "finish", end: "failed" }], notifications: [] },
  { when: "Desktop closes its input", ops: [], notifications: [] },
  { when: "agy exits", ops: [{ kind: "exit" }], notifications: [] },
];

test.each(
  PERMISSION_ENDS.flatMap((end) => [
    { ...end, how: "unanswered", ops: [...ASKED, ...end.ops] },
    { ...end, how: "refused", ops: [...ASKED, answered(false), ...end.ops] },
  ]),
)(
  "a command whose card was $how is never listed when $when: only cancellation sends a stopped notification",
  async ({ ops, notifications }) => {
    const found = await runModel(ops);
    const frames = framesOf(found.trace);
    const told = toldOf(frames);

    expect(told.row).toBeDefined();
    expect(told.ends).toEqual(notifications);
    expect(listsAndResults(frames)).toEqual(["result"]);
    expect(frames.some((frame) => frame.subtype === "task_progress")).toBe(false);
    expect(unexcused(found)).toEqual([]);
  },
);

test.each([
  { ended: "as cancelled", end: INTERRUPTED },
  { ended: "by itself", end: ENDED },
])(
  "a command whose permission card Desktop allowed may be running when agy ends the turn $ended: its row is told no end, and the list that names it is sent before the turn's result",
  async ({ end }) => {
    const found = await runModel([...ASKED, answered(true), end]);
    const frames = untilResult(framesOf(found.trace));
    const told = toldOf(frames);

    expect(told.row).toBeDefined();
    expect(told.ends).toEqual([]);
    expect(told.lists).toEqual([[told.row]]);
    expect(listsAndResults(frames)).toEqual(["list", "result"]);
  },
);

const MODEL = "--model=claude-antigravity--gem-4-neon";
const ASK_ID = 1;
const COMMAND: JsonRecord = {
  toolCallId: "bash-1",
  name: "run_command",
  title: "Run tests",
  kind: "execute",
  rawInput: wireObject([["CommandLine", "bun test"]]),
};
/** A session started in another folder, as `agy` calls Desktop's tool for it. */
const PLACE: JsonRecord = {
  toolCallId: "place-1",
  name: "call_mcp_tool",
  title: "Start there",
  rawInput: wireObject([
    ["ServerName", "ccd_session"],
    ["ToolName", "start_session"],
    ["Arguments", { cwd: "/other" }],
  ]),
};

/** What `agy` is answered when one of the options it offered is picked for it. */
function selected(optionId: string): JsonRecord {
  return { outcome: { outcome: "selected", optionId } };
}

/**
 * An `agy` that, once `asking` settles, announces `call` as pending and asks leave to run it, and ends the prompt
 * with what `prompt` settles to.
 */
function agyThatAsks(call: JsonRecord, asking: Promise<void>, prompt: Promise<AcpAnswer>): FakeAgy {
  return createFakeAgy(async (method, _params, self) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      await asking;
      self.emit(updateEnvelope({ sessionUpdate: "tool_call", status: "pending", ...call }));
      self.emit({
        jsonrpc: "2.0",
        id: ASK_ID,
        method: "session/request_permission",
        params: {
          sessionId: ROSTER_SESSION_ID,
          toolCall: call,
          options: [
            { optionId: "allow", kind: "allow_once", name: "Allow" },
            { optionId: "reject", kind: "reject_once", name: "Reject" },
          ],
        },
      });
      return await prompt;
    }
    return { kind: "result", result: {} };
  });
}

interface Answered {
  /** Every answer `agy` was given to what it asked. */
  readonly answers: readonly AgentReply[];
  /** Every frame Desktop was sent. */
  readonly frames: readonly JsonRecord[];
  /** How Desktop's rules were taken, when the run set any. */
  readonly rules: unknown;
}

/**
 * A turn, in permission mode `mode` and under `permissions` when given, in which `agy` announces `call`, asks leave
 * to run it, is answered with no card, and then ends the prompt with `stopReason`.
 */
async function endedOnceAnswered(run: {
  readonly mode: string;
  readonly call: JsonRecord;
  readonly stopReason: string;
  readonly permissions?: JsonRecord;
}): Promise<Answered> {
  const asking = Promise.withResolvers<void>();
  const prompt = Promise.withResolvers<AcpAnswer>();
  const agy = agyThatAsks(run.call, asking.promise, prompt.promise);
  const harness = createSessionHarness({ argv: [MODEL, `--permission-mode=${run.mode}`], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run it" } });
  await waitUntil(() => agy.calls.some((call) => call.method === "session/prompt"));
  if (run.permissions !== undefined) {
    const settings = { permissions: run.permissions };
    stdin.push(controlLine("rules-1", { subtype: "apply_flag_settings", settings }));
    await waitUntil(() => findControlReply(harness.emitted, "rules-1") !== undefined);
  }
  asking.resolve();
  await waitUntil(() => agy.replies.length > 0);
  prompt.resolve({ kind: "result", result: { stopReason: run.stopReason } });
  await waitUntil(() => harness.emitted.some((frame) => frame.type === "result"));
  stdin.end();
  await running;
  return {
    answers: agy.replies,
    frames: harness.emitted,
    rules: recordField(findControlReply(harness.emitted, "rules-1"), "response")?.subtype,
  };
}

/** How many cards Desktop was asked to answer. */
function cardsAsked(frames: readonly JsonRecord[]): number {
  return frames.filter((frame) => recordField(frame, "request")?.subtype === "can_use_tool").length;
}

/** How `agy` ends the prompt over the open call. */
const STOP_REASONS = [
  { ended: "as cancelled", stopReason: "cancelled", refusedEnds: ["stopped"] },
  { ended: "by itself", stopReason: "end_turn", refusedEnds: [] },
];

test.each(STOP_REASONS)(
  "a command the permission mode refused without a card is never listed when agy ends the turn $ended: only cancellation sends a stopped notification",
  async ({ stopReason, refusedEnds }) => {
    const run = await endedOnceAnswered({ mode: "dontAsk", call: COMMAND, stopReason });
    const told = toldOf(run.frames);

    expect(run.answers).toEqual([{ id: ASK_ID, result: selected("reject") }]);
    expect(cardsAsked(run.frames)).toBe(0);
    expect(told.row).toBeDefined();
    expect(told.ends).toEqual(refusedEnds);
    expect(listsAndResults(run.frames)).toEqual(["result"]);
  },
);

test.each(STOP_REASONS)(
  "a command the permission mode allowed here, with no card, may be running when agy ends the turn $ended: its row is told no end, and the list that names it is sent before the turn's result",
  async ({ stopReason }) => {
    const run = await endedOnceAnswered({ mode: "bypassPermissions", call: COMMAND, stopReason });
    const frames = untilResult(run.frames);
    const told = toldOf(frames);

    expect(run.answers).toEqual([{ id: ASK_ID, result: selected("allow") }]);
    expect(cardsAsked(run.frames)).toBe(0);
    expect(told.row).toBeDefined();
    expect(told.ends).toEqual([]);
    expect(told.lists).toEqual([[told.row]]);
    expect(listsAndResults(frames)).toEqual(["list", "result"]);
  },
);

test.each(STOP_REASONS)(
  "a place the rules deny is refused here, with no card, and a place has no row: when agy ends the turn $ended no row is ended, and no list of running rows is sent",
  async ({ stopReason }) => {
    const run = await endedOnceAnswered({
      mode: "default",
      call: PLACE,
      stopReason,
      permissions: { deny: [START_SESSION] },
    });
    const told = toldOf(run.frames);

    expect(run.rules).toBe("success");
    expect(run.answers).toEqual([{ id: ASK_ID, result: selected("reject") }]);
    expect(cardsAsked(run.frames)).toBe(0);
    // A place is a tool's call, never a command: Desktop is shown no row for it, so there is none to end or to list.
    expect(told.row).toBeUndefined();
    expect(run.frames.filter((frame) => frame.subtype === "task_notification")).toEqual([]);
    expect(told.lists).toEqual([]);
  },
);
