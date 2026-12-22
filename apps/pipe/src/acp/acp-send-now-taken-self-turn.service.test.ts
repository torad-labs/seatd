import { expect, test } from "bun:test";
import { controlLine, findControlReply, updateEnvelope } from "./_acp-fake.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import {
  commandHook,
  type HooksScene,
  INITIALIZE,
  settingsOf,
  startHooksScene,
  userLine,
} from "./_acp-hooks-scene.ts";
import { BACKGROUND_TASK, countOf, promptCalls } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * The sequence review inferred could answer a false `applied` on a turn `agy` began itself, on the real translator with
 * only its edges faked: a message typed with its hook holding, a second sent and moved by Send now while that turn
 * runs, which owes its stop to no message since none was taken, then a Stop. It does not reach a taken message: the
 * Stop ends `agy`'s own turn, so the runner takes the message sent now, held at its hook, and the first one still
 * waits. Send now on that one moves it ahead and is `applied`, and the message sent now goes first only with its
 * turn stopped as it starts, as the table promises.
 *
 * With no Stop, that turn still running: the message sent before the one sent now, admitted by its hooks first, waits
 * for the other's hooks, so the `applied` holds. It waits for nothing once they refuse that one, or it is withdrawn.
 */

const END: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const CANCELLED: AcpAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const PROMPT_HOOK = "/state/prompt-hook.sh";
const OWN = "Run background";
const TAKEN = "the task typed first";
const MOVED = "the task sent now";
/** Every prompt the session gives: `agy`'s own turn's, then the two messages'. */
const ALL_GIVEN = 3;
/** How long an answer is given to land before the next step. */
const SETTLE_MS = 30;

interface Gates {
  readonly ownTurn: PromiseWithResolvers<AcpAnswer>;
  readonly taken: PromiseWithResolvers<void>;
  readonly moved: PromiseWithResolvers<void>;
  /** What the hook of the message sent now prints, once `moved` lets it end: nothing admits it. */
  readonly movedHookSays?: string;
}

/** A session whose first turn ended with `agy` working on its own, a turn it began itself and still holds open. */
async function startOwnTurn(gates: Gates): Promise<HooksScene> {
  const wakeup = createFakeWakeupWatch();
  const scene = startHooksScene({
    settings: settingsOf([["UserPromptSubmit", [commandHook(PROMPT_HOOK)]]]),
    canSteer: true,
    wakeupWatch: wakeup.port,
    answers: {
      [PROMPT_HOOK]: (payload: JsonRecord) => {
        if (payload.prompt === TAKEN) {
          return { until: gates.taken.promise };
        }
        if (payload.prompt === MOVED) {
          return { until: gates.moved.promise, stdout: gates.movedHookSays ?? "" };
        }
        return {};
      },
    },
    turnUpdates: [[{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Started." } }]],
    prompt: (index: number): Promise<AcpAnswer> | AcpAnswer => {
      if (index === 0) {
        return gates.ownTurn.promise;
      }
      return END;
    },
  });
  scene.stdin.push(INITIALIZE);
  scene.stdin.push(userLine("u-own", OWN));
  await waitUntil(() => scene.harness.emitted.some((line) => JSON.stringify(line).includes("Started.")));
  wakeup.emit({ kind: "user_input", content: `<USER_REQUEST>\n${OWN}\n</USER_REQUEST>` });
  wakeup.emit({
    kind: "tool_result",
    status: "RUNNING",
    content: `Tool is running as a background task with task id: ${BACKGROUND_TASK}`,
    backgroundTaskId: BACKGROUND_TASK,
    backgroundDescription: "suite",
  });
  wakeup.emit({ kind: "planner", thinking: "", content: "Waiting.", toolCalls: [], usage: undefined });
  await waitUntil(() => countOf(scene.harness.emitted, (line) => line.type === "result") === 1);
  scene.agy.emit(
    updateEnvelope({ sessionUpdate: "tool_call", toolCallId: "own-tool", title: "check", kind: "execute" }),
  );
  await waitUntil(() => JSON.stringify(scene.harness.emitted).includes("own-tool"));
  return scene;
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

/** Whether `agy` was sent a cancel after the prompt carrying `text` and before the next prompt. */
function stoppedAfter(scene: HooksScene, text: string): boolean {
  const { calls } = scene.agy;
  const at = calls.findIndex(
    (call) => call.method === "session/prompt" && JSON.stringify(call.params.prompt).includes(text),
  );
  const next = calls.findIndex((call, index) => index > at && call.method === "session/prompt");
  return calls.slice(at, next).some((call) => call.method === "session/cancel");
}

/** Whether `agy` was given the message `text`. */
function isGiven(scene: HooksScene, text: string): boolean {
  return givenOf(scene).some((prompt) => prompt.includes(text));
}

function givenOf(scene: HooksScene): readonly string[] {
  return promptCalls(scene.agy).map((call) => JSON.stringify(call.prompt));
}

test("Send now during agy's own turn, then a Stop: Send now on the message behind the one sent now is applied, and stops that one's turn as it starts", async () => {
  const gates: Gates = {
    ownTurn: Promise.withResolvers<AcpAnswer>(),
    taken: Promise.withResolvers<void>(),
    moved: Promise.withResolvers<void>(),
  };
  const scene = await startOwnTurn(gates);
  const outcomes: (string | undefined)[] = [];
  try {
    scene.stdin.push(userLine("u-taken", TAKEN));
    await waitUntil(
      () => scene.runs.some((run) => run.payload.prompt === TAKEN),
      "the first message's hook runs",
    );
    scene.stdin.push(userLine("u-moved", MOVED));
    outcomes.push(await sendNow(scene, "send-now-1", "u-moved"));
    scene.stdin.push(controlLine("stop-1", { subtype: "interrupt" }));
    await waitUntil(
      () => scene.agy.calls.some((call) => call.method === "session/cancel"),
      "the Stop's cancel",
    );
    // The Stop ended agy's own turn: the runner takes the message sent now, held at its hook, past none.
    gates.taken.resolve();
    await waitUntil(
      () => scene.runs.some((run) => run.payload.prompt === MOVED),
      "the moved message's hook runs",
    );
    await Bun.sleep(SETTLE_MS);
    outcomes.push(await sendNow(scene, "send-now-2", "u-taken"));
    gates.moved.resolve();
    await Bun.sleep(SETTLE_MS);
    gates.ownTurn.resolve(CANCELLED);
    await waitUntil(() => givenOf(scene).length === ALL_GIVEN, "both messages given");
  } finally {
    gates.taken.resolve();
    gates.moved.resolve();
    gates.ownTurn.resolve(CANCELLED);
    scene.stdin.end();
    await scene.running;
  }
  expect(outcomes).toEqual(["applied", "applied"]);
  expect(givenOf(scene)).toEqual([
    expect.stringContaining(OWN),
    expect.stringContaining(MOVED),
    expect.stringContaining(TAKEN),
  ]);
  expect(stoppedAfter(scene, MOVED)).toBe(true);
});

/**
 * `agy`'s own turn runs, Send now moved the second message ahead of the first, and the first one's hooks have admitted
 * it while the second's still decide. `goOn` goes on from there; what `agy` was given in the end is returned.
 */
async function firstAdmittedBeforeMoved(
  movedHookSays: string | undefined,
  goOn: (scene: HooksScene, gates: Gates) => Promise<void>,
): Promise<{
  readonly outcome: string | undefined;
  readonly given: readonly string[];
}> {
  const gates: Gates = {
    ownTurn: Promise.withResolvers<AcpAnswer>(),
    taken: Promise.withResolvers<void>(),
    moved: Promise.withResolvers<void>(),
    ...(movedHookSays !== undefined && { movedHookSays }),
  };
  const scene = await startOwnTurn(gates);
  let outcome: string | undefined;
  try {
    scene.stdin.push(userLine("u-taken", TAKEN));
    scene.stdin.push(userLine("u-moved", MOVED));
    outcome = await sendNow(scene, "send-now-1", "u-moved");
    gates.taken.resolve();
    await waitUntil(
      () => scene.runs.some((run) => run.payload.prompt === MOVED),
      "the moved message's hook runs",
    );
    // Time for the first message to go ahead, were it let: the order given in the end would show it.
    await Bun.sleep(SETTLE_MS);
    await goOn(scene, gates);
  } finally {
    gates.taken.resolve();
    gates.moved.resolve();
    gates.ownTurn.resolve(CANCELLED);
    scene.stdin.end();
    await scene.running;
  }
  return { outcome, given: givenOf(scene) };
}

test("a message whose hooks admit it first does not go ahead of the one Send now moved while that one's hooks decide", async () => {
  const { outcome, given } = await firstAdmittedBeforeMoved(undefined, async (scene, gates) => {
    gates.moved.resolve();
    await waitUntil(
      () => scene.agy.calls.some((call) => call.method === "session/cancel"),
      "agy's own turn stopped",
    );
    gates.ownTurn.resolve(CANCELLED);
    await waitUntil(() => givenOf(scene).length === ALL_GIVEN, "both messages given");
  });
  expect(outcome).toBe("applied");
  expect(given).toEqual([
    expect.stringContaining(OWN),
    expect.stringContaining(MOVED),
    expect.stringContaining(TAKEN),
  ]);
});

test("a message waiting behind the one Send now moved runs during agy's own turn once that one's hooks refuse it", async () => {
  const refusal = JSON.stringify({ decision: "block", reason: "Refused by the hook." });
  const { given } = await firstAdmittedBeforeMoved(refusal, async (scene, gates) => {
    gates.moved.resolve();
    await waitUntil(() => isGiven(scene, TAKEN), "the first message given");
  });
  expect(given).toEqual([expect.stringContaining(OWN), expect.stringContaining(TAKEN)]);
});

test("a message waiting behind the one Send now moved runs once that one is withdrawn, its hooks still deciding", async () => {
  const { given } = await firstAdmittedBeforeMoved(undefined, async (scene) => {
    const withdrawal = wireObject([
      ["subtype", "cancel_async_message"],
      ["message_uuid", "u-moved"],
    ]);
    scene.stdin.push(controlLine("withdraw-1", withdrawal));
    await waitUntil(() => isGiven(scene, TAKEN), "the first message given");
    const answered = recordField(findControlReply(scene.harness.emitted, "withdraw-1"), "response");
    expect(recordField(answered, "response")?.cancelled).toBe(true);
  });
  expect(given).toEqual([expect.stringContaining(OWN), expect.stringContaining(TAKEN)]);
});
