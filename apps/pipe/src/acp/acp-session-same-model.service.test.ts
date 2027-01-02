import { expect, test } from "bun:test";
import { callsOf, promptTextOf } from "./_acp-brief-scene.ts";
import { askedOf } from "./_acp-config-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Claude Desktop sends a session's program a `set_model` naming the model it was launched on, 1-2 s after the launcher
 * started it, and the name may differ only by a context-window tag. The session's first message (its brief) must go
 * through that switch as if it never came: one prompt, never stopped, cleared, restarted or sent again, whether the
 * switch arrives before the brief's turn starts, while it runs, or after it ended.
 */

const LAUNCH_MODEL = "claude-antigravity--gem-4-neon";
const TAGGED_MODEL = "claude-antigravity--gem-4-neon[1m]";
const BRIEF = "Brief: summarize the open pull requests";

type Timing = "before the turn" | "during the turn" | "after the turn";

interface SwitchRun {
  readonly agy: FakeAgy;
  readonly emitted: JsonRecord[];
  readonly reply: JsonRecord | undefined;
  /** Whether the turn's result had been written at the moment `set_model` was answered. */
  readonly isTurnOverAtReply: boolean;
}

function turnResults(run: SwitchRun): JsonRecord[] {
  return run.emitted.filter((line) => line.type === "result");
}

/** Runs the brief's turn on a fake `agy` and sends `set_model` at the given moment of it. */
async function runWithSetModel(timing: Timing): Promise<SwitchRun> {
  const turn = Promise.withResolvers<AgentAnswer>();
  const agy = createFakeAgy((method) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      if (timing === "during the turn") {
        return turn.promise;
      }
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: [`--model=${LAUNCH_MODEL}`], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined, "the initialize reply");
  const askModel = (): void =>
    stdin.push(controlLine("model-1", { subtype: "set_model", model: TAGGED_MODEL }));
  const modelAnswered = (): Promise<void> =>
    waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined, "the set_model reply");
  const brief = (): void => {
    stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: BRIEF } });
  };
  const turnEnded = (): Promise<void> =>
    waitUntil(() => harness.emitted.some((line) => line.type === "result"), "the turn's result");
  if (timing === "before the turn") {
    askModel();
    await modelAnswered();
    brief();
    await turnEnded();
  } else if (timing === "during the turn") {
    brief();
    await waitUntil(() => agy.calls.some((call) => call.method === "prompt"), "the brief's prompt");
    askModel();
    await waitUntil(() => agy.calls.some((call) => call.method === "configure"), "the model given to agy");
    turn.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    await modelAnswered();
  } else {
    brief();
    await turnEnded();
    askModel();
    await modelAnswered();
  }
  stdin.end();
  await running;
  const reply = findControlReply(harness.emitted, "model-1");
  const resultAt = harness.emitted.findIndex((line) => line.type === "result");
  return {
    agy,
    emitted: harness.emitted,
    reply,
    isTurnOverAtReply: harness.emitted.slice(resultAt).some((line) => line === reply),
  };
}

/** What happened to the brief's turn, as plain facts a test compares whole. */
function outcomeOf(run: SwitchRun): {
  readonly isSwitchAnswered: boolean;
  readonly promptsSent: number;
  readonly isBriefInPrompt: boolean;
  readonly sessionsOpened: number;
  readonly cancelsSent: number;
  readonly resultErrors: unknown[];
  readonly upstreamModels: number;
  readonly isTurnOverAtReply: boolean;
} {
  const prompts = callsOf(run.agy, "prompt");
  return {
    isSwitchAnswered: stringField(recordField(run.reply, "response"), "subtype") === "success",
    promptsSent: prompts.length,
    isBriefInPrompt: prompts.length > 0 && promptTextOf(prompts[0]).includes(BRIEF),
    sessionsOpened: callsOf(run.agy, "open").length,
    cancelsSent: callsOf(run.agy, "stop").length,
    resultErrors: turnResults(run).map((line) => line.is_error),
    upstreamModels: new Set(askedOf(run.agy, "model")).size,
    isTurnOverAtReply: run.isTurnOverAtReply,
  };
}

const INTACT = {
  isSwitchAnswered: true,
  promptsSent: 1,
  isBriefInPrompt: true,
  sessionsOpened: 1,
  cancelsSent: 0,
  resultErrors: [false],
  upstreamModels: 1,
};

test("reapplying a model with a window tag never restarts or interrupts the brief's turn", async () => {
  for (const when of ["before the turn", "during the turn", "after the turn"] as const) {
    const run = await runWithSetModel(when);
    expect(outcomeOf(run), when).toEqual({ ...INTACT, isTurnOverAtReply: when !== "before the turn" });
  }
});
