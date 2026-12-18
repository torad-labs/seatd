import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import { commandHook, type HooksScene, settingsOf, startHooksScene, userLine } from "./_acp-hooks-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpSessionDeps, JsonRecord } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * Send now twice in one turn with UserPromptSubmit hooks, on the real translator with only its edges faked. The runner
 * has taken a message for `agy`, admitted, and waits for `agy` to open; Send now on a waiting message whose hooks are still deciding
 * moves it ahead and owes the taken message's work a stop once those hooks admit it (`stopsFor`, the form without
 * `isAtStart`). A second Send now, on the taken message, is `too_late`: at the press the order cannot be promised. If
 * the moved message's hooks admit it before the taken message reaches its yield, the taken message yields and goes
 * second, so `applied` would have been false; if they block it, the taken message runs first and nothing stops it,
 * so `too_late` under-promised. The session cannot know at the press which comes, and never answers a false `applied`.
 */

const PROMPT_HOOK = "/state/prompt-hook.sh";
const SETTINGS: JsonRecord = settingsOf([["UserPromptSubmit", [commandHook(PROMPT_HOOK)]]]);
const TAKEN = "the task already taken";
const MOVED = "the task sent now";
const BLOCK: string = JSON.stringify({ decision: "block", reason: "Blocked by the prompt hook." });
/** How long the moved message's admission is given to land before `agy` opens for the taken message. */
const SETTLE_MS = 20;

interface Scene {
  readonly scene: HooksScene;
  /** Lets `agy` open, so the taken message goes on to its yield and its turn. */
  openAgy(): void;
  /** Lets the moved message's hook answer, blocking it or not as the scene was started. */
  answerMoved(): void;
}

/**
 * The runner has taken `u-taken`, admitted, and waits for `agy` to open; `u-moved`, sent after it, waits with its hook
 * still deciding. Hooks run one prompt at a time, so the taken message's hook answers first.
 */
async function takenWithMovedDeciding(isMovedBlocked: boolean): Promise<Scene> {
  const open = Promise.withResolvers<void>();
  const moved = Promise.withResolvers<void>();
  let movedOut = "";
  if (isMovedBlocked) {
    movedOut = BLOCK;
  }
  const scene = startHooksScene({
    settings: SETTINGS,
    answers: {
      [PROMPT_HOOK]: (payload: JsonRecord) => {
        if (payload.prompt === MOVED) {
          return { until: moved.promise, stdout: movedOut };
        }
        return {};
      },
    },
    wrapDeps: (deps: AcpSessionDeps): AcpSessionDeps => ({
      ...deps,
      startAgy: async (
        ...args: Parameters<AcpSessionDeps["startAgy"]>
      ): ReturnType<AcpSessionDeps["startAgy"]> => {
        await open.promise;
        return await deps.startAgy(...args);
      },
    }),
  });
  // Without `initialize` first, `agy` is opened only for the message taken, once its hook admits it.
  scene.stdin.push(userLine("u-taken", TAKEN));
  scene.stdin.push(userLine("u-moved", MOVED));
  await waitUntil(
    () => scene.runs.some((run) => run.payload.prompt === MOVED),
    "the moved message's hook runs",
  );
  return { scene, openAgy: open.resolve, answerMoved: moved.resolve };
}

async function sendNow(scene: HooksScene, requestId: string, uuid: string): Promise<string | undefined> {
  const request = wireObject([
    ["subtype", "update_queued_message"],
    ["message_uuid", uuid],
    ["priority", "now"],
  ]);
  scene.stdin.push(controlLine(requestId, request));
  await waitUntil(
    () => findControlReply(scene.harness.emitted, requestId) !== undefined,
    "Send now answered",
  );
  const response = recordField(findControlReply(scene.harness.emitted, requestId), "response");
  return stringField(recordField(response, "response"), "outcome");
}

function promptsOf(scene: HooksScene): readonly string[] {
  return scene.agy.calls
    .filter((call) => call.method === "session/prompt")
    .map((call) => JSON.stringify(call.params.prompt));
}

function stopsOf(scene: HooksScene): number {
  return scene.agy.calls.filter((call) => call.method === "session/cancel").length;
}

/** Presses Send now on the moved message, then on the taken one; then the moved one's hook answers, and `agy` opens. */
async function pressTwiceThenAnswer(found: Scene): Promise<readonly (string | undefined)[]> {
  const { scene } = found;
  const outcomes: (string | undefined)[] = [];
  try {
    outcomes.push(await sendNow(scene, "send-now-1", "u-moved"));
    outcomes.push(await sendNow(scene, "send-now-2", "u-taken"));
    found.answerMoved();
    await Bun.sleep(SETTLE_MS);
    found.openAgy();
    await waitUntil(
      () => promptsOf(scene).some((prompt) => prompt.includes(TAKEN)),
      "the taken message runs",
    );
  } finally {
    found.answerMoved();
    found.openAgy();
    scene.stdin.end();
    await scene.running;
  }
  return outcomes;
}

test("Send now twice in one turn with hooks, the moved message admitted first: the second is too late, and the moved message goes first", async () => {
  const found = await takenWithMovedDeciding(false);
  const outcomes = await pressTwiceThenAnswer(found);
  expect(outcomes).toEqual(["applied", "too_late"]);
  expect(promptsOf(found.scene)).toEqual([expect.stringContaining(MOVED), expect.stringContaining(TAKEN)]);
});

test("Send now twice in one turn with hooks, the moved message blocked: the second is too late though its message then runs first", async () => {
  const found = await takenWithMovedDeciding(true);
  const outcomes = await pressTwiceThenAnswer(found);
  expect(outcomes).toEqual(["applied", "too_late"]);
  expect(promptsOf(found.scene)).toEqual([expect.stringContaining(TAKEN)]);
  expect(stopsOf(found.scene)).toBe(0);
});
