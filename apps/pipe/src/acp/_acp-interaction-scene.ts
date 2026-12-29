import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  type LineStream,
  type SessionHarness,
} from "./_acp-fake.ts";
import { askOf, createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import type { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { countedWakeup, sceneWires } from "./_acp-interaction-edges.ts";
import { readContentOf } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpSessionDeps, AgentAnswer, JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import type { InteractionFact, TurnEndedFact } from "./acp-interaction.types.ts";
import { isInteractionFact } from "./acp-interaction-kinds.policy.ts";
import type { InteractionObserver, SessionFact, WorkFact } from "./acp-interaction-work.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/** The real session, scripted agent edges, and an ordered record of facts and frames. */
const MODEL = "--model=claude-antigravity--gem-4-neon";
const END_TURN: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const CANCELLED: AgentAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const IDLE_MS = 5;

type Seen =
  | { readonly kind: "fact"; readonly fact: InteractionFact }
  | { readonly kind: "work"; readonly fact: WorkFact }
  | { readonly kind: "frame"; readonly line: JsonRecord };

function seenOf(fact: SessionFact): Seen {
  if (isInteractionFact(fact)) {
    return { kind: "fact", fact };
  }
  return { kind: "work", fact };
}

interface InteractionScene {
  /** Each `agy` the bridge was given, in the order it started them. */
  readonly agys: readonly FakeAgy[];
  readonly harness: SessionHarness;
  readonly stdin: LineStream;
  readonly running: Promise<void>;
  readonly wakeup: ReturnType<typeof createFakeWakeupWatch>;
  readonly seen: Seen[];
  /**
   * The answer each prompt waits on, in the order `agy` was given them, across every `agy`: the turn's, so prompts
   * given in one turn share it.
   */
  readonly prompts: PromiseWithResolvers<AgentAnswer>[];
  /** How many times the bridge looked at the transcript before a turn's end. */
  looks(): number;
}

interface SceneOptions {
  readonly protocol?: typeof runAcpSession;
  readonly isObserved?: boolean;
  /** How many `agy`s the bridge may start, one after another; one unless given. */
  readonly agyCount?: number;
  /** How many times `agy` can be started before no start of it works any more; always unless given. */
  readonly workingStarts?: number;
  /** A start that does not work throws, rather than saying why. */
  readonly isFailureThrown?: boolean;
  /** Where each fact goes as well, as a real observer edge would keep it. */
  readonly alsoObserve?: InteractionObserver;
  /** Who reads each line the bridge writes: Desktop, or an adapter when the session is run for one. */
  alsoWrite?(line: JsonRecord): void;
  /** Reads what a turn used, in place of an `agy` that never says. */
  readonly readAgyUsage?: AcpSessionDeps["readAgyUsage"];
  /** An adapter runs the session, so what is written to it are actions and what it writes is its record. */
  readonly isRecorded?: boolean;
}

/** An `agy` whose every turn waits for the test's answer; a prompt given meanwhile goes in the same turn. */
function scriptedAgy(prompts: PromiseWithResolvers<AgentAnswer>[]): FakeAgy {
  let turn: PromiseWithResolvers<AgentAnswer> | undefined;
  const over = (): void => {
    turn = undefined;
  };
  return createFakeAgy((method: string): Promise<AgentAnswer> | AgentAnswer => {
    if (method === "open" || method === "reopen") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method !== "prompt") {
      return { kind: "result", result: {} };
    }
    if (turn === undefined) {
      turn = Promise.withResolvers<AgentAnswer>();
      void turn.promise.then(over, over);
    }
    prompts.push(turn);
    return turn.promise;
  });
}

async function interactionScene(options: SceneOptions = {}): Promise<InteractionScene> {
  const seen: Seen[] = [];
  const prompts: PromiseWithResolvers<AgentAnswer>[] = [];
  const agys = Array.from({ length: options.agyCount ?? 1 }, () => scriptedAgy(prompts));
  const [first] = agys;
  if (first === undefined) {
    throw new Error("a scene needs an agy");
  }
  const counted = countedWakeup();
  const harness = createSessionHarness({ argv: [MODEL], agy: first, wakeupWatch: counted.wakeup.port });
  const started = { count: 0 };
  const stdin = createLineStream();
  const { lines, write, observe } = sceneWires(options, { lines: stdin.iterable, log: harness.deps.log });
  const run = options.protocol ?? runAcpSession;
  const running = run(
    {
      ...harness.deps,
      unsolicitedIdleMs: IDLE_MS,
      replySettleMs: IDLE_MS,
      ...(options.readAgyUsage !== undefined && { readAgyUsage: options.readAgyUsage }),
      writeLine: (line: JsonRecord): void => {
        seen.push({ kind: "frame", line });
        harness.deps.writeLine(line);
        write(line);
      },
      startAgy: () => {
        if (started.count >= (options.workingStarts ?? Number.POSITIVE_INFINITY)) {
          if (options.isFailureThrown === true) {
            throw new Error("agy binary unavailable");
          }
          return { connection: undefined, reason: "agy binary unavailable" };
        }
        const agy = agys[Math.min(started.count, agys.length - 1)] ?? first;
        started.count += 1;
        return { connection: agy.connection, reason: "" };
      },
      ...(options.isObserved !== false && {
        observeInteraction: (fact: SessionFact): void => {
          seen.push(seenOf(fact));
          observe(fact);
        },
      }),
    },
    lines,
  );
  if (options.isRecorded !== true) {
    stdin.push(controlLine("init-1", { subtype: "initialize" }));
    await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined, "initialized");
  }
  return { agys, harness, stdin, running, wakeup: counted.wakeup, seen, prompts, looks: counted.looks };
}

function send(scene: InteractionScene, uuid: string, more: JsonRecord = {}): void {
  scene.stdin.push({ type: "user", uuid, message: { role: "user", content: `Message ${uuid}` }, ...more });
}

/** Everything `agy` said so far has been taken in. */
async function barrier(agy: FakeAgy | undefined): Promise<void> {
  await waitUntil(() => agy?.isHeard() === true, "agy's words taken in");
}

/** Desktop asks the bridge something; done once the bridge answered. */
async function control(scene: InteractionScene, id: string, request: JsonRecord): Promise<void> {
  scene.stdin.push(controlLine(id, request));
  await waitUntil(() => findControlReply(scene.harness.emitted, id) !== undefined, `the answer to ${id}`);
}

function update(agy: FakeAgy | undefined, said: JsonRecord): void {
  agy?.emit(updateOf(said));
}

function say(agy: FakeAgy | undefined, text: string): void {
  update(agy, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
}

function think(agy: FakeAgy | undefined, text: string): void {
  agy?.emit(updateOf({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } }));
}

function callTool(agy: FakeAgy | undefined, toolCallId: string): void {
  agy?.emit(
    updateOf({
      sessionUpdate: "tool_call",
      toolCallId,
      title: "List files",
      kind: "read",
      status: "pending",
    }),
  );
  agy?.emit(updateOf({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" }));
}

function askPermission(agy: FakeAgy | undefined, toolCallId: string): void {
  agy?.emit(askOf({ toolCallId, title: "Write notes.md", kind: "edit", rawInput: { path: "notes.md" } }));
}

/** The step `agy` writes as it reads the `nth` prompt it was given, across every `agy`, in its real shape. */
function readStep(scene: InteractionScene, nth: number): WakeupTranscriptStep {
  const calls = scene.agys.flatMap((agy) => agy.calls.filter((call) => call.method === "prompt"));
  return { kind: "user_input", content: readContentOf(calls[nth - 1]?.params) };
}

function facts(scene: InteractionScene): readonly InteractionFact[] {
  return scene.seen.filter((seen) => seen.kind === "fact").map((seen) => seen.fact);
}

function frames(scene: InteractionScene): readonly JsonRecord[] {
  return scene.seen.filter((seen) => seen.kind === "frame").map((seen) => seen.line);
}

/** The ids Desktop was asked permissions by, in order. */
function questionIds(scene: InteractionScene): readonly string[] {
  return frames(scene)
    .filter((line) => recordField(line, "request")?.subtype === "can_use_tool")
    .map((line) => stringField(line, "request_id") ?? "");
}

/** Desktop answers what it was asked by `requestId`. */
function answerQuestion(scene: InteractionScene, requestId: string, response: JsonRecord): void {
  scene.stdin.push({
    type: "control_response",
    response: Object.fromEntries([
      ["subtype", "success"],
      ["request_id", requestId],
      ["response", response],
    ]),
  });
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
  answerQuestion,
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
  questionIds,
  readStep,
  results,
  say,
  send,
  think,
  update,
};
