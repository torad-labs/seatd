import type { TraceEvent } from "./_acp-model-trace.ts";
import type { JsonRecord } from "./acp.types.ts";

/*
 * Questions `agy` asks: a permission or an elicitation, which it waits on from the moment it writes it, refusing a
 * new prompt at the door until it is answered (`_acp-model-launch.ts`). One the translator has not read yet waits in
 * `agy`'s channel and is read with what `agy` wrote after it, as a real one is when it crosses a prompt on the way:
 * a message typed then is steered to an `agy` still waiting on the question, which refuses it, and the translator
 * holds that refused steer until the question is answered or a step of the turn ends. What is still unread is read
 * before the session closes the launch, or Desktop its input: written earlier, it arrives first.
 */

/** A launch's side of its questions: how it writes to the translator, and what it wrote that is not read yet. */
interface Questioned {
  readonly index: number;
  readonly agent: { emit(message: JsonRecord): void };
  readonly unread: JsonRecord[];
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

/** The translator reads the questions `agy` wrote and it has not read yet. */
function readQuestions(launch: Pick<Questioned, "agent" | "unread">): void {
  for (const request of launch.unread.splice(0)) {
    launch.agent.emit(request);
  }
}

export { readQuestions, writeQuestion };
