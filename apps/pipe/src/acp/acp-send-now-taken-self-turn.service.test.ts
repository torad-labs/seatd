import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import { type HooksScene, sendNow, startOwnTurn, userLine } from "./_acp-hooks-scene.ts";
import { promptCalls } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";

/*
 * A sequence on a turn `agy` began itself where Send now must not answer a false `applied`, on the real translator with
 * only its edges faked: a message typed with its hook holding, a second sent and moved by Send now while that turn
 * runs, which owes its stop to no message since none was taken, then a Stop. It does not reach a taken message: the
 * Stop ends `agy`'s own turn, so the runner takes the message sent now, held at its hook, and the first one still
 * waits. Send now on that one moves it ahead and is `applied`, and the message sent now goes first only with its
 * turn stopped as it starts, as the table promises.
 *
 * With no Stop, that turn still running: the message sent before the one sent now, admitted by its hooks first, waits
 * for the other's hooks, so the `applied` holds. It waits for nothing once they refuse that one, or it is withdrawn.
 */

const CANCELLED: AgentAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const OWN = "Run background";
const TAKEN = "the task typed first";
const MOVED = "the task sent now";
/** Every prompt the session gives: `agy`'s own turn's, then the two messages'. */
const ALL_GIVEN = 3;
/** How long an answer is given to land before the next step. */
const SETTLE_MS = 30;

interface Gates {
  readonly ownTurn: PromiseWithResolvers<AgentAnswer>;
  readonly taken: PromiseWithResolvers<void>;
  readonly moved: PromiseWithResolvers<void>;
  /** What the hook of the message sent now prints, once `moved` lets it end: nothing admits it. */
  readonly movedHookSays?: string;
}

/** `agy`'s own turn, each of the two messages' hooks held at its gate. */
function startGated(gates: Gates): Promise<HooksScene> {
  return startOwnTurn({
    words: OWN,
    ownTurn: gates.ownTurn.promise,
    promptHook: (payload: JsonRecord) => {
      if (payload.prompt === TAKEN) {
        return { until: gates.taken.promise };
      }
      if (payload.prompt === MOVED) {
        return { until: gates.moved.promise, stdout: gates.movedHookSays ?? "" };
      }
      return {};
    },
  });
}

/** Whether `agy` was sent a cancel after the prompt carrying `text` and before the next prompt. */
function stoppedAfter(scene: HooksScene, text: string): boolean {
  const { calls } = scene.agy;
  const at = calls.findIndex(
    (call) => call.method === "prompt" && JSON.stringify(call.params.prompt).includes(text),
  );
  const next = calls.findIndex((call, index) => index > at && call.method === "prompt");
  return calls.slice(at, next).some((call) => call.method === "stop");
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
    ownTurn: Promise.withResolvers<AgentAnswer>(),
    taken: Promise.withResolvers<void>(),
    moved: Promise.withResolvers<void>(),
  };
  const scene = await startGated(gates);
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
    await waitUntil(() => scene.agy.calls.some((call) => call.method === "stop"), "the Stop's cancel");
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
): Promise<{ readonly outcome: string | undefined; readonly given: readonly string[] }> {
  const gates: Gates = {
    ownTurn: Promise.withResolvers<AgentAnswer>(),
    taken: Promise.withResolvers<void>(),
    moved: Promise.withResolvers<void>(),
    ...(movedHookSays !== undefined && { movedHookSays }),
  };
  const scene = await startGated(gates);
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

test("a message its hooks admit first waits for the one Send now moved, until that one's hooks decide or it is withdrawn", async () => {
  const refusal = JSON.stringify({ decision: "block", reason: "Refused by the hook." });
  const admitted = await firstAdmittedBeforeMoved(undefined, async (scene, gates) => {
    gates.moved.resolve();
    await waitUntil(() => scene.agy.calls.some((call) => call.method === "stop"), "agy's own turn stopped");
    gates.ownTurn.resolve(CANCELLED);
    await waitUntil(() => givenOf(scene).length === ALL_GIVEN, "both messages given");
  });
  const refused = await firstAdmittedBeforeMoved(refusal, async (scene, gates) => {
    gates.moved.resolve();
    await waitUntil(() => isGiven(scene, TAKEN), "the first message given after the refusal");
  });
  const withdrawn = await firstAdmittedBeforeMoved(undefined, async (scene) => {
    const withdrawal = wireObject([
      ["subtype", "cancel_async_message"],
      ["message_uuid", "u-moved"],
    ]);
    scene.stdin.push(controlLine("withdraw-1", withdrawal));
    await waitUntil(() => isGiven(scene, TAKEN), "the first message given after the withdrawal");
    const answered = recordField(findControlReply(scene.harness.emitted, "withdraw-1"), "response");
    expect(recordField(answered, "response")?.cancelled).toBe(true);
  });
  for (const [name, { outcome, given }, order] of [
    ["admitted", admitted, [OWN, MOVED, TAKEN]],
    ["refused", refused, [OWN, TAKEN]],
    ["withdrawn", withdrawn, [OWN, TAKEN]],
  ] as const) {
    expect(outcome, name).toBe("applied");
    expect(given, name).toEqual(order.map((text) => expect.stringContaining(text)));
  }
});
