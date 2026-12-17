import { ELICITATION_PARAMS, PERMISSION_PARAMS } from "./_acp-agent-surface-rows.ts";
import type { TraceEvent } from "./_acp-model-trace.ts";
import type { AgentRequestMethod } from "./_acp-session-model-ops.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField } from "./acp-json.policy.ts";

/*
 * Questions `agy` asks: a permission or an elicitation, which it waits on from the moment it writes it, refusing a
 * new prompt at the door until it is answered (`_acp-model-launch.ts`). One the translator has not read yet waits in
 * `agy`'s channel and is read with what `agy` wrote after it, as a real one is when it crosses a prompt on the way:
 * a message typed then is steered to an `agy` still waiting on the question, which refuses it, and the translator
 * holds that refused steer until the question is answered or a step of the turn ends. What is still unread is read
 * before the session closes the launch, or Desktop its input: written earlier, it arrives first. `agy` may withdraw
 * a question no one answered, as ACP's `$/cancel_request` lets it.
 */

/**
 * The requests of `agy`'s that open a card, which it can withdraw: while one is unanswered, `agy` refuses a new
 * prompt.
 */
const QUESTIONS: ReadonlySet<string> = new Set(["session/request_permission", "elicitation/create"]);

/** A launch's side of its questions: how it writes to the translator, and what it wrote that is not read yet. */
interface Questioned {
  readonly index: number;
  readonly agent: { emit(message: JsonRecord): void };
  readonly unread: JsonRecord[];
}

/** The params of `agy`'s request `method`, a question or a read, its tool call named by `serial`. */
function questionParams(method: AgentRequestMethod, serial: number): JsonRecord {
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

/** `agy` asks `ask`, read by the translator at once, or left unread until `readQuestions`. */
function writeQuestion(
  trace: TraceEvent[],
  launch: Questioned,
  ask: {
    readonly id: number;
    readonly method: string;
    readonly params: JsonRecord;
    readonly isUnread?: boolean | undefined;
  },
): void {
  trace.push({ kind: "ask", launch: launch.index, id: ask.id, method: ask.method });
  const request: JsonRecord = { jsonrpc: "2.0", id: ask.id, method: ask.method, params: ask.params };
  if (ask.isUnread === true) {
    launch.unread.push(request);
  } else {
    launch.agent.emit(request);
  }
}

/** The questions launch `index` asked that nothing answered yet, oldest first. */
function unansweredQuestions(trace: readonly TraceEvent[], index: number): readonly number[] {
  const open: number[] = [];
  for (const event of trace) {
    if (event.kind === "ask" && event.launch === index && QUESTIONS.has(event.method)) {
      open.push(event.id);
    } else if (event.kind === "reply" && event.launch === index && typeof event.id === "number") {
      const at = open.indexOf(event.id);
      if (at >= 0) {
        open.splice(at, 1);
      }
    }
  }
  return open;
}

/**
 * `agy` withdraws an unanswered question, `pick` choosing which (`$/cancel_request`), written after all it wrote
 * before, so the translator reads it after the question. It waits on the question until the translator answers it.
 */
function withdrawQuestion(trace: readonly TraceEvent[], launch: Questioned, pick: number): void {
  const open = unansweredQuestions(trace, launch.index);
  const id = open[pick % Math.max(1, open.length)];
  if (id === undefined) {
    return;
  }
  const notice: JsonRecord = { jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: id } };
  if (launch.unread.length > 0) {
    launch.unread.push(notice);
  } else {
    launch.agent.emit(notice);
  }
}

/** The translator reads the questions `agy` wrote and it has not read yet. */
function readQuestions(launch: Pick<Questioned, "agent" | "unread">): void {
  for (const request of launch.unread.splice(0)) {
    launch.agent.emit(request);
  }
}

/** Whether a question `agy` asked on this launch is still unanswered: one it withdrew is, until it is answered. */
function isAsking(trace: readonly TraceEvent[], launch: number): boolean {
  return unansweredQuestions(trace, launch).length > 0;
}

export { isAsking, questionParams, readQuestions, withdrawQuestion, writeQuestion };
