import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  type LineStream,
  ROSTER_RESULT,
  ROSTER_SESSION_ID,
  type SessionHarness,
  updateEnvelope,
} from "./_acp-fake.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord, WakeupTranscriptStep, WakeupWatcher } from "./acp.types.ts";
import type { InteractionFact, InteractionObserver, TurnEndedFact } from "./acp-interaction.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * The scene the interaction-trace tests of the bridge share: the real ACP session (`runAcpSession`) with each `agy`
 * it starts a fake whose prompts stay open until the test answers them, the transcript `agy` writes as the bridge
 * watches it, and one log holding, in the order they happened, every fact the trace gave its observer and every line
 * Desktop was shown. A scene without an observer is the bridge exactly as it runs with none.
 */

const MODEL = "--model=claude-antigravity--gem-4-neon";
const END_TURN: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const CANCELLED: AcpAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const IDLE_MS = 5;
const READ_NOTE =
  "<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-21T10:15:01-06:00.\n</ADDITIONAL_METADATA>";

type Seen =
  | { readonly kind: "fact"; readonly fact: InteractionFact }
  | { readonly kind: "frame"; readonly line: JsonRecord };

interface InteractionScene {
  /** Each `agy` the bridge was given, in the order it started them. */
  readonly agys: readonly FakeAgy[];
  readonly harness: SessionHarness;
  readonly stdin: LineStream;
  readonly running: Promise<void>;
  readonly wakeup: ReturnType<typeof createFakeWakeupWatch>;
  readonly seen: Seen[];
  /** The answer each `session/prompt` waits on, in the order `agy` was given them, across every `agy`. */
  readonly prompts: PromiseWithResolvers<AcpAnswer>[];
  /** How many times the bridge looked at the transcript before a turn's end. */
  looks(): number;
}

interface SceneOptions {
  readonly isObserved?: boolean;
  /** How many `agy`s the bridge may start, one after another; one unless given. */
  readonly agyCount?: number;
  readonly canSteerTurns?: boolean;
  /** Whether no `agy` can be started at all. */
  readonly isUnavailable?: boolean;
  /** Where each fact goes as well, as a real observer edge would keep it. */
  readonly alsoObserve?: InteractionObserver;
  /** Who reads each line the bridge writes, in place of Desktop, such as an adapter. */
  alsoWrite?(line: JsonRecord): void;
}

/** An `agy` whose every prompt waits for the test's answer, except that a new prompt ends the one still running. */
function scriptedAgy(prompts: PromiseWithResolvers<AcpAnswer>[]): FakeAgy {
  const running: { prompt?: PromiseWithResolvers<AcpAnswer> } = {};
  return createFakeAgy((method: string): Promise<AcpAnswer> | AcpAnswer => {
    if (method === "session/new" || method === "session/resume" || method === "session/load") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method !== "session/prompt") {
      return { kind: "result", result: {} };
    }
    const answer = Promise.withResolvers<AcpAnswer>();
    running.prompt?.resolve(END_TURN);
    running.prompt = answer;
    prompts.push(answer);
    return answer.promise;
  });
}

/** The transcript watch, counting the looks the bridge takes before a turn's end. */
function countedWakeup(): { readonly wakeup: ReturnType<typeof createFakeWakeupWatch>; looks(): number } {
  const wakeup = createFakeWakeupWatch();
  const counted = { looks: 0 };
  const { watch } = wakeup.port;
  const port = {
    watch: (options: Parameters<typeof watch>[0]): WakeupWatcher => {
      const watcher = watch(options);
      return {
        ...watcher,
        pollNow: (): Promise<void> => {
          counted.looks += 1;
          return watcher.pollNow?.() ?? Promise.resolve();
        },
      };
    },
  };
  return { wakeup: { ...wakeup, port }, looks: (): number => counted.looks };
}

async function interactionScene(options: SceneOptions = {}): Promise<InteractionScene> {
  const seen: Seen[] = [];
  const prompts: PromiseWithResolvers<AcpAnswer>[] = [];
  const agys = Array.from({ length: options.agyCount ?? 1 }, () => scriptedAgy(prompts));
  const [first] = agys;
  if (first === undefined) {
    throw new Error("a scene needs an agy");
  }
  const counted = countedWakeup();
  const harness = createSessionHarness({ argv: [MODEL], agy: first, wakeupWatch: counted.wakeup.port });
  const started = { count: 0 };
  const stdin = createLineStream();
  const running = runAcpSession(
    {
      ...harness.deps,
      unsolicitedIdleMs: IDLE_MS,
      replySettleMs: IDLE_MS,
      canSteerTurns: options.canSteerTurns ?? true,
      writeLine: (line: JsonRecord): void => {
        seen.push({ kind: "frame", line });
        harness.deps.writeLine(line);
        options.alsoWrite?.(line);
      },
      startAgy: () => {
        if (options.isUnavailable === true) {
          return Promise.resolve({ connection: undefined, reason: "agy binary unavailable" });
        }
        const agy = agys[Math.min(started.count, agys.length - 1)] ?? first;
        started.count += 1;
        return Promise.resolve({ connection: agy.connection, reason: "" });
      },
      ...(options.isObserved !== false && {
        observeInteraction: (fact: InteractionFact): void => {
          seen.push({ kind: "fact", fact });
          options.alsoObserve?.(fact);
        },
      }),
    },
    stdin.iterable,
  );
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined, "initialized");
  return { agys, harness, stdin, running, wakeup: counted.wakeup, seen, prompts, looks: counted.looks };
}

function send(scene: InteractionScene, uuid: string, more: JsonRecord = {}): void {
  scene.stdin.push({ type: "user", uuid, message: { role: "user", content: `Message ${uuid}` }, ...more });
}

const barriers = { next: 900 };

/** `agy` asks something the bridge refuses at once: every line `agy` sent before it has been taken in. */
async function barrier(agy: FakeAgy | undefined): Promise<void> {
  const id = barriers.next;
  barriers.next += 1;
  agy?.emit({ jsonrpc: "2.0", id, method: "future/barrier", params: {} });
  await waitUntil(() => agy?.replies.some((reply) => reply.id === id) === true, "agy's lines taken in");
}

/** Desktop asks the bridge something; done once the bridge answered. */
async function control(scene: InteractionScene, id: string, request: JsonRecord): Promise<void> {
  scene.stdin.push(controlLine(id, request));
  await waitUntil(() => findControlReply(scene.harness.emitted, id) !== undefined, `the answer to ${id}`);
}

function say(agy: FakeAgy | undefined, text: string): void {
  agy?.emit(updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }));
}

function think(agy: FakeAgy | undefined, text: string): void {
  agy?.emit(updateEnvelope({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } }));
}

function callTool(agy: FakeAgy | undefined, toolCallId: string): void {
  agy?.emit(
    updateEnvelope({
      sessionUpdate: "tool_call",
      toolCallId,
      title: "List files",
      kind: "read",
      status: "pending",
    }),
  );
  agy?.emit(updateEnvelope({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" }));
}

function askPermission(agy: FakeAgy | undefined, id: number, toolCallId: string): void {
  agy?.emit({
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: {
      sessionId: ROSTER_SESSION_ID,
      toolCall: { toolCallId, title: "Write notes.md", kind: "edit", rawInput: { path: "notes.md" } },
      options: [
        { optionId: "allow", kind: "allow_once", name: "Allow" },
        { optionId: "reject", kind: "reject_once", name: "Reject" },
      ],
    },
  });
}

/** The step `agy` writes as it reads the `nth` prompt it was given, across every `agy`, in its real shape. */
function readStep(scene: InteractionScene, nth: number): WakeupTranscriptStep {
  const calls = scene.agys.flatMap((agy) => agy.calls.filter((call) => call.method === "session/prompt"));
  const body = arrayField(calls[nth - 1]?.params, "prompt")
    .filter(isJsonRecord)
    .filter((block) => block.type === "text")
    .map((block) => stringField(block, "text") ?? "")
    .join("");
  return { kind: "user_input", content: `<USER_REQUEST>\n${body}\n</USER_REQUEST>\n${READ_NOTE}` };
}

function facts(scene: InteractionScene): readonly InteractionFact[] {
  return scene.seen.filter((seen) => seen.kind === "fact").map((seen) => seen.fact);
}

function frames(scene: InteractionScene): readonly JsonRecord[] {
  return scene.seen.filter((seen) => seen.kind === "frame").map((seen) => seen.line);
}

function endedTurns(scene: InteractionScene): readonly TurnEndedFact[] {
  return facts(scene).filter(
    (fact): fact is TurnEndedFact => fact.kind === "turn" && fact.status === "ended",
  );
}

/** Each fact as a line a reader can compare: what it is, of which input or turn, on which connection. */
function factLines(scene: InteractionScene): readonly string[] {
  return facts(scene).map((fact) => {
    if (fact.kind === "generation") {
      return `generation ${fact.status} g${fact.generation}`;
    }
    if (fact.kind === "input") {
      return `input ${fact.input} ${fact.status} ${fact.turn ?? "-"} g${fact.generation ?? "-"}`;
    }
    if (fact.kind === "turn") {
      return `turn ${fact.turn} ${fact.status} by ${fact.opener ?? "self"} g${fact.generation}`;
    }
    if (fact.status === "settled") {
      return `prompt ${fact.outcome} ${fact.turn ?? "-"} g${fact.generation}`;
    }
    return `prompt ${fact.status} ${fact.turn ?? "-"} g${fact.generation}`;
  });
}

/** Desktop's results, each as whose turn it ended, whether as an error, and its result text. */
function results(scene: InteractionScene): readonly string[] {
  return frames(scene)
    .filter((line) => line.type === "result")
    .map((line) => `${String(line.user_message_uuid)} ${String(line.is_error)} "${String(line.result)}"`);
}

/** The text of every assistant message Desktop was shown, in order. */
function assistantTexts(scene: InteractionScene): readonly string[] {
  return frames(scene)
    .filter((line) => line.type === "assistant")
    .flatMap((line) => arrayField(recordField(line, "message"), "content"))
    .filter(isJsonRecord)
    .filter((block) => block.type === "text")
    .map((block) => stringField(block, "text") ?? "");
}

async function closeScene(scene: InteractionScene): Promise<void> {
  for (const prompt of scene.prompts) {
    prompt.resolve(END_TURN);
  }
  scene.stdin.end();
  await scene.running;
}

export type { InteractionScene };
export {
  askPermission,
  assistantTexts,
  barrier,
  CANCELLED,
  callTool,
  closeScene,
  control,
  END_TURN,
  endedTurns,
  factLines,
  facts,
  frames,
  interactionScene,
  readStep,
  results,
  say,
  send,
  think,
};
