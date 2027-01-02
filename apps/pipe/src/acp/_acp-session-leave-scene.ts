import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import {
  type AgentReply,
  askOf,
  createFakeAgy,
  type FakeAgy,
  ROSTER_RESULT,
  updateOf,
} from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * A scripted `agy` that announces a call and asks leave to run it, and what Desktop was told of that call: its row, the
 * ends the row was told, the lists it was in and the cards the person was asked (`acp-session-leave.service.test.ts`).
 */

const MODEL = "--model=claude-antigravity--gem-4-neon";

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

/**
 * An `agy` that, once `asking` settles, announces `call` as pending and asks leave to run it, and ends the prompt
 * with what `prompt` settles to.
 */
function agyThatAsks(call: JsonRecord, asking: Promise<void>, prompt: Promise<AgentAnswer>): FakeAgy {
  return createFakeAgy(async (method, _params, self) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      await asking;
      self.emit(updateOf({ sessionUpdate: "tool_call", status: "pending", ...call }));
      self.emit(askOf(call));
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
  const prompt = Promise.withResolvers<AgentAnswer>();
  const agy = agyThatAsks(run.call, asking.promise, prompt.promise);
  const harness = createSessionHarness({ argv: [MODEL, `--permission-mode=${run.mode}`], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run it" } });
  await waitUntil(() => agy.calls.some((call) => call.method === "prompt"));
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

/** The same row contract applies whether Desktop or the local mode answered agy's question. */
function commandOutcome(frames: readonly JsonRecord[]): {
  readonly hasRow: boolean;
  readonly ends: readonly unknown[];
  readonly listed: readonly (readonly boolean[])[];
  readonly order: readonly string[];
  readonly hasProgress: boolean;
} {
  const { row, ends, lists } = toldOf(frames);
  return {
    hasRow: row !== undefined,
    ends,
    listed: lists.map((list) => list.map((id) => id === row)),
    order: listsAndResults(frames),
    hasProgress: frames.some((frame) => frame.subtype === "task_progress"),
  };
}

export { agyThatAsks, cardsAsked, commandOutcome, endedOnceAnswered, listsAndResults, MODEL, toldOf };
