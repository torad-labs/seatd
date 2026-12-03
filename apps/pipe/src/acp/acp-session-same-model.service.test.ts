import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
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

function callsOf(agy: FakeAgy, method: string): JsonRecord[] {
  return agy.calls.filter((call) => call.method === method).map((call) => call.params);
}

function promptText(params: JsonRecord | undefined): string {
  return arrayField(params, "prompt")
    .filter(isJsonRecord)
    .map((block) => stringField(block, "text") ?? "")
    .join("");
}

/** The model `agy` was told to use, at every `session/set_config_option` the session sent for it. */
function modelsSet(agy: FakeAgy): (string | undefined)[] {
  return callsOf(agy, "session/set_config_option")
    .filter((params) => params.configId === "model")
    .map((params) => stringField(params, "value"));
}

/** Runs the brief's turn on a fake `agy` and sends `set_model` at the given moment of it. */
async function runWithSetModel(timing: Timing, model: string): Promise<SwitchRun> {
  const turn = Promise.withResolvers<AcpAnswer>();
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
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
  const switchModel = async (): Promise<boolean> => {
    stdin.push(controlLine("model-1", { subtype: "set_model", model }));
    await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined, "the set_model reply");
    return harness.emitted.some((line) => line.type === "result");
  };
  const brief = (): void => {
    stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: BRIEF } });
  };
  const turnEnded = (): Promise<void> =>
    waitUntil(() => harness.emitted.some((line) => line.type === "result"), "the turn's result");
  let isTurnOverAtReply = false;
  if (timing === "before the turn") {
    isTurnOverAtReply = await switchModel();
    brief();
    await turnEnded();
  } else if (timing === "during the turn") {
    brief();
    await waitUntil(() => agy.calls.some((call) => call.method === "session/prompt"), "the brief's prompt");
    isTurnOverAtReply = await switchModel();
    turn.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    await turnEnded();
  } else {
    brief();
    await turnEnded();
    isTurnOverAtReply = await switchModel();
  }
  stdin.end();
  await running;
  return {
    agy,
    emitted: harness.emitted,
    reply: findControlReply(harness.emitted, "model-1"),
    isTurnOverAtReply,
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
  const prompts = callsOf(run.agy, "session/prompt");
  return {
    isSwitchAnswered: stringField(recordField(run.reply, "response"), "subtype") === "success",
    promptsSent: prompts.length,
    isBriefInPrompt: prompts.length > 0 && promptText(prompts[0]).includes(BRIEF),
    sessionsOpened: callsOf(run.agy, "session/new").length,
    cancelsSent: callsOf(run.agy, "session/cancel").length,
    resultErrors: turnResults(run).map((line) => line.is_error),
    upstreamModels: new Set(modelsSet(run.agy)).size,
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

test("a same-model set_model with only a window tag, sent before the brief's turn starts, is answered and the brief runs once on the same model", async () => {
  const run = await runWithSetModel("before the turn", TAGGED_MODEL);

  expect(outcomeOf(run)).toEqual({ ...INTACT, isTurnOverAtReply: false });
});

test("a same-model set_model with only a window tag, sent while the brief's turn runs, is answered before the turn ends and the turn finishes once", async () => {
  const run = await runWithSetModel("during the turn", TAGGED_MODEL);

  expect(outcomeOf(run)).toEqual({ ...INTACT, isTurnOverAtReply: false });
});

test("a same-model set_model with only a window tag, sent after the brief's turn ended, is answered and starts no further turn", async () => {
  const run = await runWithSetModel("after the turn", TAGGED_MODEL);

  expect(outcomeOf(run)).toEqual({ ...INTACT, isTurnOverAtReply: true });
});

test("a set_model naming the launch model exactly, sent while the brief's turn runs, leaves the turn running and it finishes once", async () => {
  const run = await runWithSetModel("during the turn", LAUNCH_MODEL);

  expect(outcomeOf(run)).toEqual({ ...INTACT, isTurnOverAtReply: false });
});
