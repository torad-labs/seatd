import { ELICITATION_PARAMS, PERMISSION_PARAMS, updateParams } from "./_acp-agent-surface-rows.ts";
import { requestBodyForSubtype } from "./_acp-conformance-helpers.ts";
import { controlLine } from "./_acp-fake.ts";
import {
  answerPrompts,
  END_TURN,
  liveAgent,
  type ModelWorld,
  startModelSession,
} from "./_acp-model-world.ts";
import type { AgentRequestMethod, ModelOp, PromptEnd } from "./_acp-session-model-ops.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * Applies the model's operations to one session, and keeps the ledger the invariants are checked against: every
 * control request Desktop sent, by id and subtype, and every request `agy` sent, by id and method.
 */

/** `agy`'s request ids start far from the ones the translator's own requests use. */
const FIRST_AGENT_ID = 1000;
const INTERNAL_ERROR = -32_603;
const PROMPT_ANSWERS: ReadonlyMap<PromptEnd, AcpAnswer> = new Map<PromptEnd, AcpAnswer>([
  ["end_turn", END_TURN],
  ["cancelled", { kind: "result", result: { stopReason: "cancelled" } }],
  ["failed", { kind: "refused", code: INTERNAL_ERROR, message: "agy failed the prompt" }],
]);

interface ModelRun {
  readonly world: ModelWorld;
  readonly desktopRequests: Map<string, string>;
  readonly agentRequests: Map<number, string>;
  /** The uuids of the messages Desktop sent, so it can withdraw one. */
  readonly messages: string[];
  /** Question cards Desktop has answered, so it never answers one twice. */
  readonly answeredCards: Set<string>;
  isInputClosed: boolean;
  serial: number;
}

function startModelRun(): ModelRun {
  return {
    world: startModelSession(),
    desktopRequests: new Map(),
    agentRequests: new Map(),
    messages: [],
    answeredCards: new Set(),
    isInputClosed: false,
    serial: 0,
  };
}

function nextSerial(run: ModelRun): number {
  run.serial += 1;
  return run.serial;
}

function sendControl(run: ModelRun, request: JsonRecord): void {
  const id = `desktop-${nextSerial(run)}`;
  run.desktopRequests.set(id, stringField(request, "subtype") ?? "?");
  run.world.stdin.push(controlLine(id, request));
}

/** Question cards the translator sent that Desktop has not answered yet, cancelled ones included. */
function openCards(run: ModelRun): readonly JsonRecord[] {
  return run.world.harness.emitted.filter(
    (line) =>
      stringField(line, "type") === "control_request" &&
      stringField(recordField(line, "request"), "subtype") === "can_use_tool" &&
      !run.answeredCards.has(stringField(line, "request_id") ?? ""),
  );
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
  run.answeredCards.add(id);
  let decision: JsonRecord = { behavior: "deny", message: "No." };
  if (op.isAllowed) {
    decision = { behavior: "allow", updatedInput: allowedInput(recordField(card, "request")) };
  }
  run.world.stdin.push({ type: "control_response", response: successFor(id, decision) });
}

function applyDesktop(run: ModelRun, op: ModelOp): void {
  const { stdin } = run.world;
  if (op.kind === "initialize") {
    sendControl(run, { subtype: "initialize" });
  } else if (op.kind === "control") {
    sendControl(run, requestBodyForSubtype(op.subtype));
  } else if (op.kind === "mode") {
    sendControl(run, { subtype: "set_permission_mode", mode: op.mode });
  } else if (op.kind === "interrupt") {
    sendControl(run, { subtype: "interrupt" });
  } else if (op.kind === "user") {
    const uuid = `user-${nextSerial(run)}`;
    run.messages.push(uuid);
    stdin.push({ type: "user", uuid, message: { role: "user", content: `message ${uuid}` } });
  } else if (op.kind === "cancel_message") {
    const uuid = run.messages[op.pick % Math.max(1, run.messages.length)] ?? "user-none";
    sendControl(
      run,
      wireObject([
        ["subtype", "cancel_async_message"],
        ["message_uuid", uuid],
      ]),
    );
  } else if (op.kind === "answer") {
    answerCard(run, op);
  } else if (op.kind === "answer_unknown") {
    stdin.push({ type: "control_response", response: successFor(`nobody-${nextSerial(run)}`, {}) });
  } else if (op.kind === "unknown_type") {
    stdin.push({ type: "future_line_type", detail: "a line type no version of Desktop sends" });
  } else if (op.kind === "malformed") {
    stdin.pushText('{"type":"user","message":');
  } else if (op.kind === "close_input") {
    run.isInputClosed = true;
    stdin.end();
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

function applyAgent(run: ModelRun, op: ModelOp): void {
  const agent = liveAgent(run.world);
  if (op.kind === "finish") {
    answerPrompts(run.world, PROMPT_ANSWERS.get(op.end) ?? END_TURN, { isAll: false });
  } else if (agent !== undefined && op.kind === "update") {
    agent.emit({ jsonrpc: "2.0", method: "session/update", params: updateParams(op.update) });
  } else if (agent !== undefined && op.kind === "ask") {
    const id = FIRST_AGENT_ID + nextSerial(run);
    run.agentRequests.set(id, op.method);
    agent.emit({ jsonrpc: "2.0", id, method: op.method, params: requestParams(op.method, id) });
  }
}

const AGENT_OPS: ReadonlySet<ModelOp["kind"]> = new Set(["update", "ask", "finish"]);

/** Desktop can do nothing once its input is closed; `agy` can act as long as it is live. */
function applyOp(run: ModelRun, op: ModelOp): void {
  if (AGENT_OPS.has(op.kind)) {
    applyAgent(run, op);
  } else if (!run.isInputClosed) {
    applyDesktop(run, op);
  }
}

export type { ModelRun };
export { applyOp, startModelRun };
