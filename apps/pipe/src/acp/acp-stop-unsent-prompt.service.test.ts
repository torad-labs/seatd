import { expect, test } from "bun:test";
import { runAgyDesktop } from "../stream-v2/pipe-agy-desktop.service.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  type SessionHarness,
} from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { commandHook, INITIALIZE, settingsOf, startHooksScene, userLine } from "./_acp-hooks-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpSessionDeps, AgentAnswer, JsonRecord, TranscriptStore } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * Stop for a message `agy` has not been given (#119), on the real translator with only its edges faked, at the last
 * steps before `agy` has it: the message's line written to the transcript just before its prompt, and the answer to a
 * `UserPromptSubmit` hook that blocked it. A message a Stop reached in the first is answered as stopped and `agy` is
 * never given it; one the hook's block answered keeps no mark of the Stop, so a message sent again under its uuid runs.
 */

const MODEL_ARG = "--model=claude-antigravity--gem-4-neon";
const STOP = controlLine("stop-1", { subtype: "interrupt" });
const TURN_END: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const BLOCKED = "Not now.";

interface Outcome {
  readonly uuid: string | undefined;
  readonly isError: unknown;
  readonly stopReason: string | undefined;
}

function resultsOf(emitted: readonly JsonRecord[]): readonly Outcome[] {
  return emitted
    .filter((line) => line.type === "result")
    .map((line) => ({
      uuid: stringField(line, "user_message_uuid"),
      isError: line.is_error,
      stopReason: stringField(line, "stop_reason"),
    }));
}

/** The words of each prompt `agy` was given. */
function promptsOf(agy: FakeAgy): readonly string[] {
  return agy.calls
    .filter((call) => call.method === "prompt")
    .map((call) => JSON.stringify(call.params.prompt));
}

/** Desktop's Stop, read and answered. */
async function pressStop(stdin: { push(line: JsonRecord): void }, harness: SessionHarness): Promise<void> {
  stdin.push(STOP);
  await waitUntil(() => findControlReply(harness.emitted, "stop-1") !== undefined, "the Stop answered");
}

/** The transcript, whose write of the message `uuid`'s own line is held, the first time, until `release`. */
interface HeldTranscript {
  wrap(deps: AcpSessionDeps): AcpSessionDeps;
  /** Settles once the write is held. */
  readonly reached: Promise<void>;
  release(): void;
}

function heldTranscriptOf(uuid: string): HeldTranscript {
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let isArmed = true;
  const isHeld = (line: string): boolean =>
    isArmed && line.includes('"type":"user"') && line.includes(`"uuid":"${uuid}"`);
  return {
    wrap: (deps: AcpSessionDeps): AcpSessionDeps => ({
      ...deps,
      openTranscript: (sessionId: string): TranscriptStore => {
        const store = deps.openTranscript(sessionId);
        return {
          ...store,
          appendLine: async (line: string, options?: { readonly isRequired?: boolean }): Promise<void> => {
            if (isHeld(line)) {
              isArmed = false;
              reached.resolve();
              await released.promise;
            }
            await store.appendLine(line, options);
          },
        };
      },
    }),
    reached: reached.promise,
    release: released.resolve,
  };
}

test("a Stop while the message's line is written just before its prompt stops it before agy has it", async () => {
  const agy = createFakeAgy((method): AgentAnswer => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      return TURN_END;
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: [MODEL_ARG], agy });
  const transcript = heldTranscriptOf("u-1");
  const stdin = createLineStream();
  const running = runAgyDesktop(transcript.wrap(harness.deps), stdin.iterable);
  stdin.push(INITIALIZE);
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined, "agy opened");
  stdin.push(userLine("u-1", "first task"));
  await transcript.reached;
  await pressStop(stdin, harness);
  transcript.release();
  await waitUntil(() => resultsOf(harness.emitted).length > 0, "the stopped message's result");
  stdin.push(userLine("u-2", "second task"));
  await waitUntil(() => resultsOf(harness.emitted).length > 1, "the next message's result");
  stdin.end();
  await running;
  expect(promptsOf(agy)).toEqual([expect.stringContaining("second task")]);
  expect(resultsOf(harness.emitted)).toEqual([
    { uuid: "u-1", isError: true, stopReason: "cancelled" },
    { uuid: "u-2", isError: false, stopReason: "end_turn" },
  ]);
});

test("a Stop while a hook's block of a message is answered leaves no mark: the message sent again under its uuid runs", async () => {
  const transcript = heldTranscriptOf("u-1");
  const scene = startHooksScene({
    settings: settingsOf([["UserPromptSubmit", [commandHook("gate")]]]),
    answers: {
      gate: (payload: JsonRecord) => {
        if (payload.prompt === "first task") {
          return { stdout: JSON.stringify({ decision: "block", reason: BLOCKED }) };
        }
        return { stdout: "" };
      },
    },
    wrapDeps: transcript.wrap,
  });
  scene.stdin.push(INITIALIZE);
  await waitUntil(() => findControlReply(scene.harness.emitted, "init-1") !== undefined, "agy opened");
  scene.stdin.push(userLine("u-1", "first task"));
  await transcript.reached;
  await pressStop(scene.stdin, scene.harness);
  transcript.release();
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 0, "the blocked message's result");
  scene.stdin.push(userLine("u-1", "first task, said again"));
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 1, "the message sent again has its result");
  scene.stdin.end();
  await scene.running;
  expect(promptsOf(scene.agy)).toEqual([expect.stringContaining("first task, said again")]);
  expect(resultsOf(scene.harness.emitted)).toEqual([
    { uuid: "u-1", isError: false, stopReason: "end_turn" },
    { uuid: "u-1", isError: false, stopReason: "end_turn" },
  ]);
});
