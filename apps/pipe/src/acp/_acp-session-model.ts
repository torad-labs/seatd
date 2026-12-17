import { TRANSLATOR_DRAIN } from "../translator-drain.policy.ts";
import { ELICITATION_PARAMS, PERMISSION_PARAMS, updateParams } from "./_acp-agent-surface-rows.ts";
import { requestBodyForSubtype } from "./_acp-conformance-helpers.ts";
import { controlLine } from "./_acp-fake.ts";
import { type LaunchFlags, OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import { END_TURN } from "./_acp-model-launch.ts";
import { readNext } from "./_acp-model-reads.ts";
import { cardIdOf, framesOf, messageText } from "./_acp-model-trace.ts";
import {
  closeInput,
  deliverAnswers,
  exitAgent,
  finishPrompt,
  liveLaunch,
  type ModelWorld,
  startModelSession,
} from "./_acp-model-world.ts";
import type { AgentRequestMethod, ModelOp, PromptEnd } from "./_acp-session-model-ops.ts";
import type { AcpAnswer, AcpSessionDeps, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * Applies the model's operations to one session. Everything Desktop and `agy` send is logged in the world's trace
 * before it is sent, so the invariants see each request, message and streamed text in its place.
 */

/** `agy`'s request ids start far from the ones the translator's own requests use. */
const FIRST_AGENT_ID = 1000;
const INTERNAL_ERROR = -32_603;
const PROMPT_ANSWERS: ReadonlyMap<PromptEnd, AcpAnswer> = new Map<PromptEnd, AcpAnswer>([
  ["end_turn", END_TURN],
  ["cancelled", { kind: "result", result: { stopReason: "cancelled" } }],
  ["failed", { kind: "refused", code: INTERNAL_ERROR, message: "Internal error" }],
]);
/** The updates that stream text, each sent with words of its own so the text can be followed to Desktop. */
const SAID_UPDATES: ReadonlySet<string> = new Set(["agent_message_chunk", "agent_thought_chunk"]);

interface ModelRun {
  readonly world: ModelWorld;
  /** The uuids of the messages Desktop sent, so it can withdraw one. */
  readonly messages: string[];
  /** The control requests Desktop sent, so it can send one again. */
  readonly controls: { readonly id: string; readonly request: JsonRecord }[];
  /** The id of `agy`'s last request, so it can use it again. */
  lastAgentId: number | undefined;
  serial: number;
}

function startModelRun(flags?: LaunchFlags, decide?: AcpSessionDeps["sendNowDecisionOf"]): ModelRun {
  return {
    world: startModelSession(flags, decide),
    messages: [],
    controls: [],
    lastAgentId: undefined,
    serial: 0,
  };
}

function nextSerial(run: ModelRun): number {
  run.serial += 1;
  return run.serial;
}

function sendControlAs(run: ModelRun, id: string, request: JsonRecord): void {
  run.controls.push({ id, request });
  run.world.trace.push({ kind: "control", id, request });
  run.world.stdin.push(controlLine(id, request));
}

function sendControl(run: ModelRun, request: JsonRecord): void {
  sendControlAs(run, `desktop-${nextSerial(run)}`, request);
}

/** Question cards the translator sent that Desktop has not answered yet, cancelled ones included. */
function openCards(run: ModelRun): readonly JsonRecord[] {
  const answered = new Set<string>();
  for (const event of run.world.trace) {
    if (event.kind === "card_answer") {
      answered.add(event.id);
    }
  }
  return framesOf(run.world.trace).filter((line) => {
    const id = cardIdOf(line);
    return id !== undefined && !answered.has(id);
  });
}

/** What a person allowing the card sends back: its own input, and a question card's first choice for each question. */
function allowedInput(card: JsonRecord | undefined): JsonRecord {
  const input = recordField(card, "input") ?? {};
  if (stringField(card, "tool_name") !== "AskUserQuestion") {
    return input;
  }
  const answers: Record<string, string> = {};
  for (const question of arrayField(input, "questions").filter(isJsonRecord)) {
    const [first] = arrayField(question, "options").filter(isJsonRecord);
    const text = stringField(question, "question");
    const label = stringField(first, "label");
    if (text !== undefined && label !== undefined) {
      answers[text] = label;
    }
  }
  return { ...input, answers };
}

/** Desktop's success answer to the request `id`. */
function successFor(id: string, body: JsonRecord): JsonRecord {
  return wireObject([
    ["subtype", "success"],
    ["request_id", id],
    ["response", body],
  ]);
}

function answerCard(run: ModelRun, op: Extract<ModelOp, { readonly kind: "answer" }>): void {
  const cards = openCards(run);
  const card = cards[op.pick % Math.max(1, cards.length)];
  const id = stringField(card, "request_id");
  if (id === undefined) {
    return;
  }
  let decision: JsonRecord = { behavior: "deny", message: "No." };
  if (op.isAllowed) {
    decision = { behavior: "allow", updatedInput: allowedInput(recordField(card, "request")) };
  }
  run.world.trace.push({ kind: "card_answer", id });
  run.world.stdin.push({ type: "control_response", response: successFor(id, decision) });
}

function sendMessage(run: ModelRun, priority: "later" | undefined): void {
  const uuid = `user-${nextSerial(run)}`;
  run.messages.push(uuid);
  run.world.trace.push({ kind: "user", uuid, priority });
  const message = { role: "user", content: messageText(uuid) };
  run.world.stdin.push({ type: "user", uuid, message, ...(priority !== undefined && { priority }) });
}

/**
 * Desktop asks about a message it sent, picked from those it sent: withdrawing it, or Send now on it, picked counting
 * back from the latest, as a person presses it on the message still waiting.
 */
function askAboutMessage(run: ModelRun, at: number, request: JsonRecord): void {
  const uuid = run.messages.at(at % Math.max(1, run.messages.length)) ?? "user-none";
  sendControl(run, { ...request, ...wireObject([["message_uuid", uuid]]) });
}

function drainRequest(canInterrupt: boolean): JsonRecord {
  if (canInterrupt) {
    return { subtype: TRANSLATOR_DRAIN, canInterrupt: true };
  }
  return { subtype: TRANSLATOR_DRAIN };
}

/** The model a picker operation names: one of the roster's, or one it does not offer. */
function pickedModel(op: Extract<ModelOp, { readonly kind: "set_model" }>): string {
  if (!op.isOffered) {
    return UNOFFERED_MODEL;
  }
  return OFFERED_MODELS[op.pick % OFFERED_MODELS.length]?.desktop ?? UNOFFERED_MODEL;
}

/** The model and effort pickers, and the settings read; false for any other operation. */
function applyPicker(run: ModelRun, op: ModelOp): boolean {
  if (op.kind === "set_model") {
    sendControl(run, { subtype: "set_model", model: pickedModel(op) });
  } else if (op.kind === "effort") {
    sendControl(run, { subtype: "apply_flag_settings", settings: { effortLevel: op.level } });
  } else if (op.kind === "get_settings") {
    sendControl(run, { subtype: "get_settings" });
  } else {
    return false;
  }
  return true;
}

/** The operations that are a control request of Desktop's; false for any other. */
function applyControl(run: ModelRun, op: ModelOp): boolean {
  if (op.kind === "initialize") {
    sendControl(run, { subtype: "initialize" });
  } else if (op.kind === "control") {
    sendControl(run, requestBodyForSubtype(op.subtype));
  } else if (op.kind === "drain") {
    sendControl(run, drainRequest(op.canInterrupt));
  } else if (op.kind === "control_again") {
    const again = run.controls[op.pick % Math.max(1, run.controls.length)];
    if (again !== undefined) {
      sendControlAs(run, again.id, again.request);
    }
  } else if (op.kind === "mode") {
    sendControl(run, { subtype: "set_permission_mode", mode: op.mode });
  } else if (op.kind === "interrupt") {
    sendControl(run, { subtype: "interrupt" });
  } else {
    return applyPicker(run, op);
  }
  return true;
}

function applyDesktop(run: ModelRun, op: ModelOp): void {
  const { stdin } = run.world;
  if (applyControl(run, op)) {
    return;
  }
  if (op.kind === "user") {
    sendMessage(run, op.priority);
  } else if (op.kind === "cancel_message") {
    askAboutMessage(run, op.pick, { subtype: "cancel_async_message" });
  } else if (op.kind === "send_now") {
    askAboutMessage(run, -1 - op.pick, { subtype: "update_queued_message", priority: "now" });
  } else if (op.kind === "answer") {
    answerCard(run, op);
  } else if (op.kind === "answer_unknown") {
    stdin.push({ type: "control_response", response: successFor(`nobody-${nextSerial(run)}`, {}) });
  } else if (op.kind === "unknown_type") {
    stdin.push({ type: "future_line_type", detail: "a line type no version of Desktop sends" });
  } else if (op.kind === "malformed") {
    stdin.pushText('{"type":"user","message":');
  } else if (op.kind === "close_input") {
    closeInput(run.world);
  }
}

function requestParams(method: AgentRequestMethod, serial: number): JsonRecord {
  if (method === "session/request_permission") {
    return {
      ...PERMISSION_PARAMS,
      toolCall: { ...recordField(PERMISSION_PARAMS, "toolCall"), toolCallId: `ask-${serial}` },
    };
  }
  if (method === "elicitation/create") {
    return { ...ELICITATION_PARAMS, toolCallId: `ask-${serial}` };
  }
  return { sessionId: "agy-sess-1", path: "/workspace/project/README.md" };
}

/** An update's params; a text update carries words no other update in the run carries. */
function updateOf(run: ModelRun, launch: number, kind: string): JsonRecord {
  const params = updateParams(kind);
  run.world.trace.push({ kind: "update", launch, update: kind });
  if (!SAID_UPDATES.has(kind)) {
    return params;
  }
  const text = `[said ${nextSerial(run)}]`;
  run.world.trace.push({ kind: "said", launch, text });
  return { ...params, update: { ...recordField(params, "update"), content: { type: "text", text } } };
}

/** The launch of `agy` that can speak: a live one whose open was answered, as there is no session before that. */
function speakingLaunch(run: ModelRun): ReturnType<typeof liveLaunch> {
  const launch = liveLaunch(run.world);
  if (launch === undefined || launch.opening.length > 0) {
    return undefined;
  }
  return launch;
}

function applyAgent(run: ModelRun, op: ModelOp): void {
  const launch = speakingLaunch(run);
  if (op.kind === "finish") {
    finishPrompt(run.world, PROMPT_ANSWERS.get(op.end) ?? END_TURN);
  } else if (op.kind === "exit") {
    exitAgent(run.world, op.isPromptFirst);
  } else if (op.kind === "deliver") {
    deliverAnswers(run.world);
  } else if (launch !== undefined && op.kind === "read") {
    readNext(run.world.reads, run.world.trace, { launch: launch.index, isCut: op.isCut });
  } else if (op.kind === "start") {
    run.world.canStart = op.canStart;
  } else if (op.kind === "slow_open") {
    run.world.isOpenSlow = op.isSlow;
  } else if (launch !== undefined && op.kind === "update") {
    const params = updateOf(run, launch.index, op.update);
    launch.agent.emit({ jsonrpc: "2.0", method: "session/update", params });
  } else if (launch !== undefined && op.kind === "ask") {
    let id = FIRST_AGENT_ID + nextSerial(run);
    if (op.isIdReused && run.lastAgentId !== undefined) {
      id = run.lastAgentId;
    }
    run.lastAgentId = id;
    run.world.trace.push({ kind: "ask", launch: launch.index, id, method: op.method });
    launch.agent.emit({ jsonrpc: "2.0", id, method: op.method, params: requestParams(op.method, id) });
  }
}

const AGENT_OPS: ReadonlySet<ModelOp["kind"]> = new Set([
  "update",
  "read",
  "ask",
  "finish",
  "deliver",
  "exit",
  "start",
  "slow_open",
]);

/** Desktop can do nothing once its input is closed; `agy` can act as long as it is live. */
function applyOp(run: ModelRun, op: ModelOp): void {
  if (AGENT_OPS.has(op.kind)) {
    applyAgent(run, op);
  } else if (!run.world.isInputClosed) {
    applyDesktop(run, op);
  }
}

export type { ModelRun };
export { applyOp, startModelRun };
