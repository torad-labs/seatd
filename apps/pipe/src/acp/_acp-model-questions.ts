import { ELICITATION_PARAMS, PERMISSION_PARAMS } from "./_acp-agent-surface-rows.ts";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import type { AgentRequestMethod } from "./_acp-session-model-ops.ts";
import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { recordField } from "./acp-json.policy.ts";

/*
 * Questions `agy` asks: a permission or an elicitation, which it waits on from the moment it writes it, refusing a
 * new prompt at the door until it is answered (`_acp-model-launch.ts`). One the translator has not read yet waits in
 * `agy`'s channel, and any request `agy` writes after it queues behind it, as a real pipe delivers what a process
 * wrote in order: written earlier, it arrives first. A message typed then is steered to an `agy` still waiting on
 * the question, which refuses it, and the translator holds that refused steer until the question is answered or a
 * step of the turn ends. What is still unread is read before the session closes the launch, or Desktop its input.
 * (`session/update` notifications are delivered as written and do not wait behind it.) `agy` may withdraw a question
 * no one answered, as ACP's `$/cancel_request` lets it.
 *
 * The model's `agy` may ask under an id one of its requests still holds. JSON-RPC names a request only by its id
 * (ACP's `$/cancel_request` names one the same way), so an answer under that id does not say which request it ends;
 * what does is its body. An answer to a question is that question's response type: a permission's carries `outcome`,
 * an elicitation's `action` (ACP's RequestPermissionResponse and CreateElicitationResponse). A typed answer ends a
 * request of its type, or failing one a question; a refusal, or a body no request type names, ends a request that is
 * not a question: the translator answers each question it reads in that question's type and refuses only what it
 * does not serve. Failing those, it ends the oldest under the id. Reading a shared id by the body is a reasonable
 * reading, not one the protocol requires: nothing in JSON-RPC or ACP forbids the reuse. The model's `agy`, the turn
 * it waits on and the checks over its trace all count what is outstanding this one way (`outstandingAfter`), so none
 * can count a question answered that its `agy` still waits on.
 */

/** The requests of `agy`'s that open a card, which it can withdraw; while one is unanswered it takes no new prompt. */
const QUESTIONS: ReadonlySet<string> = new Set(["session/request_permission", "elicitation/create"]);
/** The field only the answer to each question carries. */
const ANSWER_FIELDS: readonly (readonly [field: string, method: string])[] = [
  ["outcome", "session/request_permission"],
  ["action", "elicitation/create"],
];

/** A request `agy` sent that no answer has ended yet. */
interface Outstanding {
  readonly launch: number;
  readonly id: JsonValue;
  readonly method: string;
}

/** The method whose answer `result` is, by the field only that answer carries; none for any other body. */
function answeredMethodOf(result: JsonRecord): string | undefined {
  return ANSWER_FIELDS.find(([field]) => result[field] !== undefined)?.[1];
}

/** Notes `event` in `open`, the requests still outstanding, oldest first: an ask adds one, a reply ends one. */
function noteRequest(open: Outstanding[], event: TraceEvent): void {
  if (event.kind === "ask") {
    open.push({ launch: event.launch, id: event.id, method: event.method });
    return;
  }
  if (event.kind !== "reply") {
    return;
  }
  const key = JSON.stringify(event.id);
  const sameId = open.filter(
    (request) => request.launch === event.launch && JSON.stringify(request.id) === key,
  );
  const isTyped = event.answers !== undefined;
  const ended =
    sameId.find((request) => isTyped && request.method === event.answers) ??
    sameId.find((request) => isTyped === QUESTIONS.has(request.method)) ??
    sameId[0];
  if (ended !== undefined) {
    open.splice(open.indexOf(ended), 1);
  }
}

/** The requests outstanding after `trace`, oldest first. */
function outstandingAfter(trace: Trace): readonly Outstanding[] {
  const open: Outstanding[] = [];
  for (const event of trace) {
    noteRequest(open, event);
  }
  return open;
}

/** The questions launch `launch` asked that no answer ended yet, by id, oldest first. */
function unansweredQuestions(trace: Trace, launch: number): readonly JsonValue[] {
  return outstandingAfter(trace)
    .filter((request) => request.launch === launch && QUESTIONS.has(request.method))
    .map((request) => request.id);
}

/** A launch's side of its questions: how it writes to the translator, and the requests it wrote not read yet. */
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

/** A line `agy` writes: read now, or queued behind what it wrote before and is still unread. */
function writeAgentLine(launch: Pick<Questioned, "agent" | "unread">, line: JsonRecord): void {
  if (launch.unread.length > 0) {
    launch.unread.push(line);
  } else {
    launch.agent.emit(line);
  }
}

/**
 * `agy` asks `ask`, left unread when `isUnread`; otherwise read now, or queued behind an earlier unread line and
 * read with it by `readQuestions`.
 */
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
    writeAgentLine(launch, request);
  }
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
  writeAgentLine(launch, notice);
}

/** The translator reads the requests `agy` wrote and it has not read yet. */
function readQuestions(launch: Pick<Questioned, "agent" | "unread">): void {
  for (const request of launch.unread.splice(0)) {
    launch.agent.emit(request);
  }
}

/**
 * The translator reads, as it closes the connection, what `agy` wrote that it had not read: the requests among them,
 * by id and method, which no answer reaches.
 */
function readQuestionsAtClose(launch: Pick<Questioned, "agent" | "unread">): [JsonValue, string][] {
  const requests: [JsonValue, string][] = [];
  for (const line of launch.unread) {
    if (typeof line.method === "string" && line.id !== undefined) {
      requests.push([line.id, line.method]);
    }
  }
  readQuestions(launch);
  return requests;
}

/**
 * Notes the translator's reply on `launch`, a result or else a refusal, unless its connection is closed: then it
 * reaches nothing, and is none.
 */
function noteReply(
  trace: TraceEvent[],
  launch: { readonly index: number; readonly isClosed: boolean },
  reply: { readonly id: JsonValue; readonly result: JsonRecord | undefined },
): boolean {
  if (launch.isClosed) {
    return false;
  }
  let answers: string | undefined;
  if (reply.result !== undefined) {
    answers = answeredMethodOf(reply.result);
  }
  trace.push({ kind: "reply", launch: launch.index, id: reply.id, answers });
  return true;
}

/** Whether a question `agy` asked on this launch is still unanswered: one it withdrew is, until it is answered. */
function isAsking(trace: Trace, launch: number): boolean {
  return unansweredQuestions(trace, launch).length > 0;
}

export type { Outstanding };
export {
  isAsking,
  noteReply,
  noteRequest,
  outstandingAfter,
  QUESTIONS,
  questionParams,
  readQuestions,
  readQuestionsAtClose,
  withdrawQuestion,
  writeQuestion,
};
