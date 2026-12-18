import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import {
  commandHook,
  type HooksScene,
  INITIALIZE,
  settingsOf,
  startHooksScene,
  userLine,
} from "./_acp-hooks-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * Send now on a message whose UserPromptSubmit hooks wait for a mode change queued behind work the runner took for
 * `agy`, on the real translator with only its edges faked. Whether the work can be stopped for it depends on whether
 * that change begins while the work runs: with nothing ahead of it, it begins as the work's turn starts, the hooks
 * admit the message mid-turn, and the work is stopped for it; behind a request served only in its turn (a rename), it
 * begins only once the work ends, so nothing can be stopped and Send now is too late, whenever it is pressed; behind a
 * request served while `agy` is open (a read of the settings sent before it opened), it begins with the turn too.
 */

const PROMPT_HOOK = "/state/prompt-hook.sh";
const SETTINGS: JsonRecord = settingsOf([["UserPromptSubmit", [commandHook(PROMPT_HOOK)]]]);
const TAKEN = "the task already taken";
const URGENT = "the urgent task";
const END: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const CANCELLED: AcpAnswer = { kind: "result", result: { stopReason: "cancelled" } };

interface Taken {
  readonly scene: HooksScene;
  /** Lets the taken message's hook admit it, so its turn starts. */
  admitTaken(): void;
  /** Ends the taken message's turn, as `agy` ends a cancelled one if it was stopped. */
  endTakenTurn(): void;
  stops(): number;
}

/**
 * What waits in the queue ahead of the mode change: nothing; a rename, served only in its turn; or a read of the
 * settings sent before `agy` is open, served at once once it is, mid-turn included; or an earlier mode change and then a
 * rename, so the change the message waits for is the later one, held by the rename.
 */
type Ahead = "nothing" | "rename" | "settings-read" | "mode-then-rename";

/** A scene whose message taken waits at its hook until `admitTaken`, its turn running until `endTakenTurn`. */
function sceneOf(): Taken {
  const taken = Promise.withResolvers<void>();
  const turn = Promise.withResolvers<AcpAnswer>();
  const scene = startHooksScene({
    settings: SETTINGS,
    canSteer: true,
    answers: {
      [PROMPT_HOOK]: (payload: JsonRecord) => {
        if (payload.prompt === TAKEN) {
          return { until: taken.promise };
        }
        return {};
      },
    },
    prompt: (index: number): Promise<AcpAnswer> | AcpAnswer => {
      if (index > 0) {
        return END;
      }
      return turn.promise;
    },
  });
  const stops = (): number => scene.agy.calls.filter((call) => call.method === "session/cancel").length;
  const endTakenTurn = (): void => {
    if (stops() > 0) {
      turn.resolve(CANCELLED);
      return;
    }
    turn.resolve(END);
  };
  return { scene, admitTaken: taken.resolve, endTakenTurn, stops };
}

/**
 * A session whose runner took a message for `agy` and holds it at its hook, with a mode change queued behind it,
 * `ahead` of that change, and a message whose hooks wait for the change.
 */
async function takenWithModeBehind(ahead: Ahead): Promise<Taken> {
  const taken = sceneOf();
  const { scene } = taken;
  // Without `initialize` first, `agy` is opened only for the message taken, once its hook admits it.
  if (ahead !== "settings-read") {
    scene.stdin.push(INITIALIZE);
  }
  scene.stdin.push(userLine("u-taken", TAKEN));
  await waitUntil(
    () => scene.runs.some((run) => run.payload.prompt === TAKEN),
    "the taken message's hook runs",
  );
  if (ahead === "mode-then-rename") {
    scene.stdin.push(controlLine("mode-0", { subtype: "set_permission_mode", mode: "acceptEdits" }));
  }
  if (ahead === "rename" || ahead === "mode-then-rename") {
    scene.stdin.push(controlLine("rename-1", { subtype: "rename_session", title: "Renamed" }));
  } else if (ahead === "settings-read") {
    scene.stdin.push(controlLine("settings-1", { subtype: "get_settings" }));
  }
  scene.stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: "plan" }));
  scene.stdin.push(userLine("u-urgent", URGENT));
  return taken;
}

/** Presses Send now on `uuid` and returns the outcome Desktop reads from its answer. */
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

function resultsOf(scene: HooksScene): readonly (string | undefined)[] {
  return scene.harness.emitted
    .filter((line) => line.type === "result")
    .map((line) => stringField(line, "user_message_uuid"));
}

/** Lets the session finish what is queued and close. */
async function finish(taken: Taken): Promise<void> {
  taken.admitTaken();
  taken.endTakenTurn();
  taken.scene.stdin.end();
  await taken.scene.running;
}

test("with work taken and a mode change queued behind it, Send now on a message whose hooks await that mode is applied, and the work is stopped for it", async () => {
  const taken = await takenWithModeBehind("nothing");
  const { scene } = taken;
  let outcome: string | undefined;
  try {
    outcome = await sendNow(scene, "send-now-1", "u-urgent");
    taken.admitTaken();
    // Stopped for the message, or, too late, the message given into the taken work's own turn.
    await waitUntil(() => taken.stops() > 0 || promptsOf(scene).length > 1, "the message admitted mid-turn");
    taken.endTakenTurn();
    await waitUntil(() => resultsOf(scene).includes("u-taken"), "the taken work's result");
  } finally {
    await finish(taken);
  }
  expect(outcome).toBe("applied");
  expect(taken.stops()).toBe(1);
  expect(promptsOf(scene)).toEqual([expect.stringContaining(TAKEN), expect.stringContaining(URGENT)]);
  expect(resultsOf(scene)).toEqual(["u-taken", "u-urgent"]);
});

test("with a rename queued ahead of that mode change, Send now on such a message is too late before and after the work starts, and nothing is stopped", async () => {
  const taken = await takenWithModeBehind("rename");
  const { scene } = taken;
  const outcomes: (string | undefined)[] = [];
  try {
    outcomes.push(await sendNow(scene, "send-now-1", "u-urgent"));
    taken.admitTaken();
    await waitUntil(() => promptsOf(scene).length > 0, "the taken work's turn starts");
    outcomes.push(await sendNow(scene, "send-now-2", "u-urgent"));
    taken.endTakenTurn();
    await waitUntil(() => resultsOf(scene).includes("u-taken"), "the taken work's result");
  } finally {
    await finish(taken);
  }
  expect(outcomes).toEqual(["too_late", "too_late"]);
  expect(taken.stops()).toBe(0);
  expect(promptsOf(scene)).toEqual([expect.stringContaining(TAKEN), expect.stringContaining(URGENT)]);
  expect(resultsOf(scene)).toEqual(["u-taken", "u-urgent"]);
});

test("with a request served while agy is open queued ahead of that mode change, Send now on such a message is applied, and the work is stopped for it", async () => {
  const taken = await takenWithModeBehind("settings-read");
  const { scene } = taken;
  let outcome: string | undefined;
  try {
    outcome = await sendNow(scene, "send-now-1", "u-urgent");
    taken.admitTaken();
    // Stopped for the message, or, too late, the message given into the taken work's own turn.
    await waitUntil(() => taken.stops() > 0 || promptsOf(scene).length > 1, "the message admitted mid-turn");
    taken.endTakenTurn();
    await waitUntil(() => resultsOf(scene).includes("u-taken"), "the taken work's result");
  } finally {
    await finish(taken);
  }
  expect(outcome).toBe("applied");
  expect(taken.stops()).toBe(1);
  expect(promptsOf(scene)).toEqual([expect.stringContaining(TAKEN), expect.stringContaining(URGENT)]);
  expect(resultsOf(scene)).toEqual(["u-taken", "u-urgent"]);
});

test("with a mode change and then a rename queued ahead of the mode change a message's hooks await, Send now on that message is too late, and nothing is stopped", async () => {
  const taken = await takenWithModeBehind("mode-then-rename");
  const { scene } = taken;
  const outcomes: (string | undefined)[] = [];
  try {
    outcomes.push(await sendNow(scene, "send-now-1", "u-urgent"));
    taken.admitTaken();
    await waitUntil(() => promptsOf(scene).length > 0, "the taken work's turn starts");
    outcomes.push(await sendNow(scene, "send-now-2", "u-urgent"));
    taken.endTakenTurn();
    await waitUntil(() => resultsOf(scene).includes("u-taken"), "the taken work's result");
  } finally {
    await finish(taken);
  }
  expect(outcomes).toEqual(["too_late", "too_late"]);
  expect(taken.stops()).toBe(0);
  expect(promptsOf(scene)).toEqual([expect.stringContaining(TAKEN), expect.stringContaining(URGENT)]);
  expect(resultsOf(scene)).toEqual(["u-taken", "u-urgent"]);
});
