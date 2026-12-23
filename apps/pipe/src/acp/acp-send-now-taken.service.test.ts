import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import {
  commandHook,
  type HookAnswer,
  type HooksScene,
  settingsOf,
  startHooksScene,
  userLine,
} from "./_acp-hooks-scene.ts";
import { OFFERED_MODELS } from "./_acp-model-config.ts";
import { openingAfter } from "./_acp-start-hold.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpSessionDeps, JsonRecord } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * Send now on the message the runner took for `agy`, which waits for `agy` to open, while another message sent now
 * waits behind it, on the real translator with only its edges faked. The taken message yields to a message sent now
 * that is admitted by the time it reaches its yield, and has its turn stopped for one that owes it a stop. So Send now
 * on it is `too_late` while a message sent now that its hooks did not refuse waits, or one owes it a stop; it is
 * `applied` when the only one waiting was refused, or when the taken message was itself sent now and nothing owes it
 * a stop, since a message sent now yields to none.
 */

const PROMPT_HOOK = "/state/prompt-hook.sh";
const SETTINGS: JsonRecord = settingsOf([["UserPromptSubmit", [commandHook(PROMPT_HOOK)]]]);
const TAKEN = "the task taken";
const OTHER = "the other task";
const BLOCK: HookAnswer = {
  stdout: JSON.stringify({ decision: "block", reason: "Blocked by the prompt hook." }),
};
const NOW: JsonRecord = { priority: "now" };
/** How long an answer is given to land before the next step. */
const SETTLE_MS = 20;

interface Scene {
  readonly scene: HooksScene;
  /** Lets `agy` open, so the taken message goes on to its yield and its turn. */
  openAgy(): void;
}

/** A scene whose `agy` opens only once `openAgy` is called, its hook answering each prompt by `answers`. */
function sceneOf(answers: Readonly<Record<string, HookAnswer>>): Scene {
  const open = Promise.withResolvers<void>();
  const scene = startHooksScene({
    settings: SETTINGS,
    answers: {
      [PROMPT_HOOK]: (payload: JsonRecord): HookAnswer => answers[stringField(payload, "prompt") ?? ""] ?? {},
    },
    wrapDeps: (deps: AcpSessionDeps): AcpSessionDeps => ({
      ...deps,
      startAgy: openingAfter(deps.startAgy, () => open.promise),
    }),
  });
  return { scene, openAgy: open.resolve };
}

/**
 * Sends the taken message, which the runner takes and holds for `agy` to open (no `initialize` first opens it), and
 * then the other, each once the hooks before it answered: they run one prompt at a time.
 */
async function sendBoth(
  scene: HooksScene,
  lines: { readonly taken: JsonRecord; readonly other: JsonRecord },
): Promise<void> {
  scene.stdin.push(userLine("u-taken", TAKEN, lines.taken));
  await waitUntil(
    () => scene.runs.some((run) => run.payload.prompt === TAKEN),
    "the taken message's hook runs",
  );
  scene.stdin.push(userLine("u-other", OTHER, lines.other));
  await waitUntil(
    () => scene.runs.some((run) => run.payload.prompt === OTHER),
    "the other message's hook runs",
  );
  await Bun.sleep(SETTLE_MS);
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
    .filter((call) => call.method === "prompt")
    .map((call) => JSON.stringify(call.params.prompt));
}

/** Opens `agy`, waits until `count` prompts were given, and closes the session. */
async function finish(found: Scene, count: number): Promise<void> {
  try {
    found.openAgy();
    await waitUntil(() => promptsOf(found.scene).length === count, "the messages given");
  } finally {
    found.openAgy();
    found.scene.stdin.end();
    await found.scene.running;
  }
}

test("Send now on the taken message, while a line sent at priority now waits on its hooks, is too late, and that line goes first once admitted", async () => {
  const hook = Promise.withResolvers<void>();
  const found = sceneOf({ [OTHER]: { until: hook.promise } });
  await sendBoth(found.scene, { taken: {}, other: NOW });
  const outcome = await sendNow(found.scene, "send-now-1", "u-taken");
  hook.resolve();
  await Bun.sleep(SETTLE_MS);
  await finish(found, 2);
  expect(outcome).toBe("too_late");
  expect(promptsOf(found.scene)).toEqual([expect.stringContaining(OTHER), expect.stringContaining(TAKEN)]);
});

test("Send now on the taken message, while the only line sent at priority now was refused by its hooks, is applied, and it goes first", async () => {
  const found = sceneOf({ [OTHER]: BLOCK });
  await sendBoth(found.scene, { taken: {}, other: NOW });
  const outcome = await sendNow(found.scene, "send-now-1", "u-taken");
  await finish(found, 1);
  expect(outcome).toBe("applied");
  expect(promptsOf(found.scene)).toEqual([expect.stringContaining(TAKEN)]);
});

test("Send now on a taken message itself sent at priority now is applied while another sent now waits: it yields to none", async () => {
  const found = sceneOf({});
  await sendBoth(found.scene, { taken: NOW, other: NOW });
  const outcome = await sendNow(found.scene, "send-now-1", "u-taken");
  await finish(found, 2);
  expect(outcome).toBe("applied");
  expect(promptsOf(found.scene)).toEqual([expect.stringContaining(TAKEN), expect.stringContaining(OTHER)]);
});

test("Send now on a taken message sent at priority now, after Send now on another owes it a stop, is too late", async () => {
  const found = sceneOf({});
  await sendBoth(found.scene, { taken: NOW, other: {} });
  const outcomes = [
    await sendNow(found.scene, "send-now-1", "u-other"),
    await sendNow(found.scene, "send-now-2", "u-taken"),
  ];
  await finish(found, 2);
  expect(outcomes).toEqual(["applied", "too_late"]);
  expect(found.scene.agy.calls.filter((call) => call.method === "stop")).toHaveLength(1);
});

test("a message its hooks refused is answered before one sent now behind a model change, to which the taken message yields", async () => {
  const urgent = "the urgent task";
  const found = sceneOf({ [OTHER]: BLOCK });
  const { scene } = found;
  await sendBoth(scene, { taken: {}, other: {} });
  scene.stdin.push(controlLine("model-1", { subtype: "set_model", model: OFFERED_MODELS[1]?.desktop ?? "" }));
  scene.stdin.push(userLine("u-urgent", urgent, NOW));
  await waitUntil(
    () => scene.runs.some((run) => run.payload.prompt === urgent),
    "the urgent message's hook runs",
  );
  await Bun.sleep(SETTLE_MS);
  // The taken message is given in the urgent one's turn.
  await finish(found, 2);
  const answered = scene.harness.emitted.filter((line) => line.type === "result");
  expect(answered.map((line) => line.user_message_uuid)).toEqual(["u-other", "u-urgent"]);
});
