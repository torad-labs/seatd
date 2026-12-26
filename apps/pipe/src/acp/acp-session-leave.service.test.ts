import { expect, test } from "bun:test";
import { controlLine, createLineStream, createSessionHarness } from "./_acp-fake.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import { framesOf } from "./_acp-model-trace.ts";
import {
  agyThatAsks,
  cardsAsked,
  commandOutcome,
  endedOnceAnswered,
  listsAndResults,
  MODEL,
  toldOf,
} from "./_acp-session-leave-scene.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, wireObject } from "./acp-json.policy.ts";
import { START_SESSION } from "./acp-launch-rules.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * What Desktop is told of a command when `agy` ends its turn while the command's call is open, as cancelled or by its
 * own word, by what became of the leave `agy` asked for it. Through the real `runAcpSession`, in the session model's
 * world (`_acp-session-model.ts`): Desktop's message, `agy` asking leave for a command, Desktop's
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
const ASKED: readonly ModelOp[] = [{ kind: "user" }, { kind: "ask", ask: "leave" }];
/** `agy` ends the prompt it runs as cancelled. */
const INTERRUPTED: ModelOp = { kind: "finish", end: "cancelled" };
/** `agy` ends the prompt it runs by its own word. */
const ENDED: ModelOp = { kind: "finish", end: "end_turn" };

/** Desktop answers the one card open. */
function answered(isAllowed: boolean): ModelOp {
  return { kind: "answer", pick: 0, isAllowed };
}

/** The frames Desktop was sent until the first turn's result, that result among them. */
function untilResult(frames: readonly JsonRecord[]): readonly JsonRecord[] {
  return frames.slice(0, frames.findIndex((frame) => frame.type === "result") + 1);
}

const COMMAND: JsonRecord = {
  toolCallId: "bash-1",
  name: "run_command",
  title: "Run tests",
  kind: "execute",
  rawInput: wireObject([["CommandLine", "bun test"]]),
};
/** A command `agy` starts to leave running. */
const SERVER: JsonRecord = {
  ...COMMAND,
  title: "Serve",
  rawInput: wireObject([
    ["CommandLine", "bun run serve"],
    ["IsDaemon", true],
  ]),
};
/** How Desktop knows the result of a call the person declined: by the words Claude Code begins it with. */
const DECLINED = "The user doesn't want to proceed with this tool use. The tool use was rejected";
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

const STOP_REASONS: readonly { stopReason: string; end: ModelOp; refusedEnds: readonly string[] }[] = [
  { stopReason: "cancelled", end: INTERRUPTED, refusedEnds: ["stopped"] },
  { stopReason: "end_turn", end: ENDED, refusedEnds: [] },
];

test("a command is listed before the result only with leave, whether granted by Desktop or by the local mode", async () => {
  for (const { stopReason, end, refusedEnds } of STOP_REASONS) {
    const refused = { hasRow: true, ends: refusedEnds, listed: [], order: ["result"], hasProgress: false };
    const granted = {
      hasRow: true,
      ends: [],
      listed: [[true]],
      order: ["list", "result"],
      hasProgress: expect.any(Boolean),
    };
    for (const [mode, decision, shown, expected] of [
      ["dontAsk", "refuse", (frames: readonly JsonRecord[]): readonly JsonRecord[] => frames, refused],
      ["bypassPermissions", "allow", untilResult, granted],
    ] as const) {
      const isAllowed = decision === "allow";
      const label = `${stopReason} / ${mode}`;
      const local = await endedOnceAnswered({ mode, call: COMMAND, stopReason });
      expect(local.answers, label).toEqual([expect.objectContaining({ id: "bash-1", decision })]);
      expect(cardsAsked(local.frames), label).toBe(0);
      expect(commandOutcome(shown(local.frames)), label).toEqual(expected);

      const card = await runModel([...ASKED, answered(isAllowed), end]);
      const frames = framesOf(card.trace);
      expect(cardsAsked(frames), label).toBe(1);
      expect(commandOutcome(shown(frames)), `${stopReason} / Desktop ${decision}`).toEqual(expected);
      expect(unexcused(card), label).toEqual([]);
    }
    const waiting = await runModel([...ASKED, end]);
    expect(commandOutcome(framesOf(waiting.trace)), `${stopReason} / unanswered`).toEqual(refused);
    expect(unexcused(waiting), stopReason).toEqual([]);
  }
});

// With no finish operation the model closes Desktop's input and lets the agent finish the prompt.
test("losing the prompt silently retires both unanswered and refused commands", async () => {
  const endings: Readonly<Record<string, readonly ModelOp[]>> = {
    failed: [{ kind: "finish", end: "failed" }],
    inputClosed: [],
    exit: [{ kind: "exit" }],
  };
  for (const [how, ops] of Object.entries(endings)) {
    for (const decision of [[], [answered(false)]]) {
      const label = `${how} / ${decision.length} answers`;
      const found = await runModel([...ASKED, ...decision, ...ops]);
      expect(commandOutcome(framesOf(found.trace)), label).toEqual({
        hasRow: true,
        ends: [],
        listed: [],
        order: ["result"],
        hasProgress: false,
      });
      expect(unexcused(found), label).toEqual([]);
    }
  }
});

test("a place denied by rule has neither a card nor a command row under either turn ending", async () => {
  for (const { stopReason } of STOP_REASONS) {
    const run = await endedOnceAnswered({
      mode: "default",
      call: PLACE,
      stopReason,
      permissions: { deny: [START_SESSION] },
    });
    expect(run.rules, stopReason).toBe("success");
    expect(run.answers, stopReason).toEqual([expect.objectContaining({ id: "place-1", decision: "refuse" })]);
    expect(cardsAsked(run.frames), stopReason).toBe(0);
    expect(toldOf(run.frames), stopReason).toEqual({ row: undefined, ends: [], lists: [] });
    expect(
      run.frames.filter((frame) => frame.subtype === "task_notification"),
      stopReason,
    ).toEqual([]);
    expect(listsAndResults(run.frames), stopReason).toEqual(["result"]);
  }
});

/** The results Desktop was given of tool calls. */
function toolResults(frames: readonly JsonRecord[]): readonly JsonRecord[] {
  return frames
    .filter((frame) => frame.type === "user")
    .flatMap((frame) => arrayField(recordField(frame, "message"), "content"))
    .filter(isJsonRecord)
    .filter((block) => block.type === "tool_result");
}

test("a background command the person declines reads as declined, and no task is told to have failed", async () => {
  const prompt = Promise.withResolvers<AgentAnswer>();
  const agy = agyThatAsks(SERVER, Promise.resolve(), prompt.promise);
  const { deps, emitted } = createSessionHarness({ argv: [MODEL], agy });
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Serve it" } });
  await waitUntil(() => cardsAsked(emitted) === 1);
  const card = emitted.find((frame) => recordField(frame, "request")?.subtype === "can_use_tool");
  stdin.push({
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", card?.request_id],
      ["response", { behavior: "deny", message: "User rejected Bash." }],
    ]),
  });
  await waitUntil(() => agy.replies.length === 1);
  const refusal = "The user did not allow this call, so it was not run.";
  agy.emit(
    updateOf({
      sessionUpdate: "tool_call_update",
      toolCallId: "bash-1",
      status: "failed",
      rawOutput: refusal,
    }),
  );
  await waitUntil(() => toolResults(emitted).length === 1);
  prompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => emitted.some((frame) => frame.type === "result"));
  stdin.end();
  await running;

  const { row, ends, lists } = toldOf(emitted);
  expect(lists).toEqual([[row], []]);
  expect(ends).toEqual([]);
  expect(toolResults(emitted)).toEqual([
    expect.objectContaining(
      Object.fromEntries([
        ["content", expect.stringContaining(DECLINED)],
        ["is_error", true],
      ]),
    ),
  ]);
});
