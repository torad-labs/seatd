import { runAgyDesktop } from "../stream/pipe-agy-desktop.service.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  type LineStream,
  type SessionHarness,
} from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { BACKGROUND_TASK } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpSessionDeps, AgentAnswer, JsonRecord, WakeupWatchPort } from "./acp.types.ts";
import type {
  HookEnvFile,
  HookRunInput,
  HookRunOutcome,
  HookTable,
  SettingsHooks,
} from "./acp-hook-edge.types.ts";
import { envFileExportsOf } from "./acp-hook-env.policy.ts";
import { hookTableOf } from "./acp-hook-settings.policy.ts";
import { hooksListingOf } from "./acp-hooks-listing.policy.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * A Desktop session over a fake `agy` whose settings hooks run through a fake subprocess edge: each hook "command" is
 * a name the scene answers (exit code, stdout, stderr, exports it writes to `CLAUDE_ENV_FILE`), and every run is
 * recorded with the JSON it was given and the environment the session added. The hook table is parsed from settings
 * JSON exactly as it is read from disk.
 */

interface HookAnswer {
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stderr?: string;
  /** Lines the hook writes to `CLAUDE_ENV_FILE`. */
  readonly envLines?: string;
  /** Held until resolved, as a slow hook is. */
  readonly until?: Promise<void>;
}

interface HookRun {
  readonly command: string;
  readonly payload: JsonRecord;
  readonly env: Readonly<Record<string, string>>;
}

interface HooksScene {
  readonly agy: FakeAgy;
  readonly harness: SessionHarness;
  readonly stdin: LineStream;
  readonly running: Promise<void>;
  readonly runs: HookRun[];
  /** The environment `agy` was started with, as the session asked for it. */
  readonly agyEnvs: Readonly<Record<string, string>>[];
  readonly removedEnvFiles: string[];
  eventsRun(): readonly string[];
}

/** How a fake hook answers: always the same, or by the JSON it was given, as a real hook reads its stdin. */
type HookResponder = HookAnswer | ((payload: JsonRecord) => HookAnswer);

interface SceneOptions {
  readonly settings: JsonRecord;
  readonly answers?: Readonly<Record<string, HookResponder>>;
  readonly argv?: readonly string[];
  /** Updates `agy` streams before it answers each prompt, by prompt index. */
  readonly turnUpdates?: readonly (readonly JsonRecord[])[];
  prompt?(index: number): Promise<AgentAnswer> | AgentAnswer;
  readonly wakeupWatch?: WakeupWatchPort;
  /** The session's edges as the test changes them, such as one that holds a write. */
  wrapDeps?(deps: AcpSessionDeps): AcpSessionDeps;
}

const TURN_END: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };

function eventOf(run: HookRun): string {
  return stringField(run.payload, "hook_event_name") ?? "";
}

function sceneAgy(options: SceneOptions): FakeAgy {
  let prompts = 0;
  return createFakeAgy(async (method, _params, self) => {
    if (method === "open" || method === "reopen") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method !== "prompt") {
      return { kind: "result", result: {} };
    }
    const index = prompts;
    prompts += 1;
    for (const update of options.turnUpdates?.[index] ?? []) {
      self.emit(updateOf(update));
    }
    await Promise.resolve();
    return (await options.prompt?.(index)) ?? TURN_END;
  });
}

function answerOf(responder: HookResponder | undefined, payload: JsonRecord): HookAnswer {
  if (typeof responder === "function") {
    return responder(payload);
  }
  return responder ?? {};
}

function fakeHooks(
  table: HookTable,
  record: { readonly runs: HookRun[]; readonly removed: string[]; readonly answers: SceneOptions["answers"] },
): SettingsHooks {
  const written = new Map<string, string>();
  let files = 0;
  return {
    table,
    transcriptPathOf: (sessionId: string): string => `/config/projects/p/${sessionId}.jsonl`,
    runner: {
      run: async (input: HookRunInput): Promise<HookRunOutcome> => {
        const payload: JsonRecord = JSON.parse(input.stdin);
        record.runs.push({ command: input.command, payload, env: input.env });
        const answer = answerOf(record.answers?.[input.command], payload);
        await answer.until;
        const envFile: string | undefined = input.env.CLAUDE_ENV_FILE;
        if (envFile !== undefined && answer.envLines !== undefined) {
          written.set(envFile, (written.get(envFile) ?? "") + answer.envLines);
        }
        return {
          exitCode: answer.exitCode ?? 0,
          stdout: answer.stdout ?? "",
          stderr: answer.stderr ?? "",
          isTimedOut: false,
        };
      },
      openEnvFile: (): Promise<HookEnvFile> => {
        files += 1;
        const path = `/tmp/fake-env-${files}`;
        return Promise.resolve({
          path,
          exports: (): Promise<Readonly<Record<string, string>>> =>
            Promise.resolve(envFileExportsOf(written.get(path) ?? "")),
          remove: (): Promise<void> => {
            record.removed.push(path);
            return Promise.resolve();
          },
        });
      },
    },
  };
}

function startHooksScene(options: SceneOptions): HooksScene {
  const agy = sceneAgy(options);
  const harness = createSessionHarness({
    argv: options.argv ?? ["--model=claude-antigravity--gem-4-neon"],
    agy,
    ...(options.wakeupWatch !== undefined && { wakeupWatch: options.wakeupWatch }),
  });
  const runs: HookRun[] = [];
  const removed: string[] = [];
  const agyEnvs: Readonly<Record<string, string>>[] = [];
  const deps: AcpSessionDeps = {
    ...harness.deps,
    hooks: fakeHooks(hookTableOf(options.settings), { runs, removed, answers: options.answers }),
    hooksListing: hooksListingOf([{ origin: "user", scope: "user", settings: options.settings }]),
    startAgy: (started: { readonly hookEnv: Readonly<Record<string, string>> }) => {
      agyEnvs.push(started.hookEnv);
      return harness.deps.startAgy(started);
    },
  };
  const stdin = createLineStream();
  const running = runAgyDesktop(options.wrapDeps?.(deps) ?? deps, stdin.iterable);
  return {
    agy,
    harness,
    stdin,
    running,
    runs,
    agyEnvs,
    removedEnvFiles: removed,
    eventsRun: (): readonly string[] => runs.map(eventOf),
  };
}

/** Settings whose hooks are `events`, each event's matcher groups in order, as the JSON a settings file holds. */
function settingsOf(events: readonly (readonly [string, readonly JsonRecord[]])[]): JsonRecord {
  return { hooks: wireObject(events) };
}

function commandHook(command: string, matcher?: string): JsonRecord {
  return wireObject([
    ["matcher", matcher],
    ["hooks", [{ type: "command", command, timeout: 5 }]],
  ]);
}

function userLine(uuid: string, content: string, extra: JsonRecord = {}): JsonRecord {
  return { type: "user", uuid, message: { role: "user", content }, ...extra };
}

const INITIALIZE = controlLine("init-1", { subtype: "initialize" });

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

/**
 * A session whose first turn, on the message `words`, ended with `agy` working on its own: a turn it began itself and
 * holds open until `ownTurn` settles. `promptHook` answers the UserPromptSubmit hook of each message.
 */
async function startOwnTurn(options: {
  readonly words: string;
  readonly ownTurn: Promise<AgentAnswer>;
  promptHook(payload: JsonRecord): HookAnswer;
}): Promise<HooksScene> {
  const wakeup = createFakeWakeupWatch();
  const hook = "/state/prompt-hook.sh";
  const scene = startHooksScene({
    settings: settingsOf([["UserPromptSubmit", [commandHook(hook)]]]),
    wakeupWatch: wakeup.port,
    answers: { [hook]: options.promptHook },
    turnUpdates: [[{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Started." } }]],
    prompt: (index: number): Promise<AgentAnswer> | AgentAnswer => {
      if (index === 0) {
        return options.ownTurn;
      }
      return TURN_END;
    },
  });
  scene.stdin.push(INITIALIZE);
  scene.stdin.push(userLine("u-own", options.words));
  await waitUntil(() => scene.harness.emitted.some((line) => JSON.stringify(line).includes("Started.")));
  wakeup.emit({ kind: "user_input", content: `<USER_REQUEST>\n${options.words}\n</USER_REQUEST>` });
  wakeup.emit({
    kind: "tool_result",
    status: "RUNNING",
    content: `Tool is running as a background task with task id: ${BACKGROUND_TASK}`,
    backgroundTaskId: BACKGROUND_TASK,
    backgroundDescription: "suite",
  });
  wakeup.emit({ kind: "planner", thinking: "", content: "Waiting.", toolCalls: [], usage: undefined });
  await waitUntil(() => scene.harness.emitted.some((line) => line.type === "result"));
  scene.agy.emit(
    updateOf({ sessionUpdate: "tool_call", toolCallId: "own-tool", title: "check", kind: "execute" }),
  );
  await waitUntil(() => JSON.stringify(scene.harness.emitted).includes("own-tool"));
  return scene;
}

export type { HookAnswer, HookResponder, HookRun, HooksScene };
export { commandHook, fakeHooks, INITIALIZE, sendNow, settingsOf, startHooksScene, startOwnTurn, userLine };
