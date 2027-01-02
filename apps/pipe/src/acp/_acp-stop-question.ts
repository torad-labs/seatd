import { controlLine, findControlReply } from "./_acp-fake.ts";
import { stopOutcomeIn } from "./_acp-stop-outcome.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * The person at the question a Stop asks them (`acp-command-stop-ask.service.ts`), as Desktop shows it: what it says,
 * the choices on it, and their answer. A question closed with no choice is Desktop's own way to skip one.
 */

/** Desktop's side of a session: what it was sent, and its line to the translator. */
interface Desktop {
  readonly emitted: readonly JsonRecord[];
  send(line: JsonRecord): void;
}

/** What the person picks at the question; closed with no choice when there is none. */
interface Picked {
  readonly choice: string;
}

/** Desktop's Stop, and its reply with what the log says the Stop came to beside it (`outcome`). */
type StopTask = (taskId: string, requestId?: string, answer?: Picked) => Promise<JsonRecord>;

/** The questions the person already answered or closed. */
const answered = new WeakSet<JsonRecord>();

function withdrawnIn(emitted: readonly JsonRecord[]): ReadonlySet<unknown> {
  return new Set(
    emitted.filter((line) => line.type === "control_cancel_request").map((line) => line.request_id),
  );
}

/** Every question the translator put to the person, oldest first: `agy`'s own have a call of its own. */
function stopQuestionsIn(emitted: readonly JsonRecord[]): readonly JsonRecord[] {
  return emitted.filter((line) => {
    const request = recordField(line, "request");
    return (
      stringField(request, "tool_name") === "AskUserQuestion" &&
      stringField(request, "tool_use_id")?.startsWith("question_") === true
    );
  });
}

/** The question open now; none once it was answered, closed or withdrawn. */
function openStopQuestion(emitted: readonly JsonRecord[]): JsonRecord | undefined {
  const withdrawn = withdrawnIn(emitted);
  return stopQuestionsIn(emitted).find((line) => !(answered.has(line) || withdrawn.has(line.request_id)));
}

/** What the question says, and the choices on it. */
function saidBy(question: JsonRecord | undefined): {
  readonly question: string;
  readonly choices: readonly string[];
} {
  const input = recordField(recordField(question, "request"), "input");
  const [asked] = arrayField(input, "questions").filter(isJsonRecord);
  return {
    question: stringField(asked, "question") ?? "",
    choices: arrayField(asked, "options")
      .filter(isJsonRecord)
      .flatMap((option) => stringField(option, "label") ?? []),
  };
}

/** Answers the open question with `choice`, or closes it with none; false when no question is open. */
function answerStopQuestion(desktop: Desktop, choice?: string): boolean {
  const question = openStopQuestion(desktop.emitted);
  if (question === undefined) {
    return false;
  }
  answered.add(question);
  let decision: JsonRecord = { behavior: "deny", message: "Skipped." };
  if (choice !== undefined) {
    const answers = Object.fromEntries([[saidBy(question).question, choice]]);
    decision = { behavior: "allow", updatedInput: { answers } };
  }
  desktop.send({
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", stringField(question, "request_id") ?? ""],
      ["response", decision],
    ]),
  });
  return true;
}

/** Desktop's request, answered; a question the translator asks meanwhile is answered with the pick, or closed. */
function controlOver(
  desktop: Desktop,
): (id: string, request: JsonRecord, answer?: Picked) => Promise<JsonRecord | undefined> {
  return async (id: string, request: JsonRecord, answer?: Picked): Promise<JsonRecord | undefined> => {
    desktop.send(controlLine(id, request));
    await waitUntil(() => {
      answerStopQuestion(desktop, answer?.choice);
      return findControlReply(desktop.emitted, id) !== undefined;
    }, `the reply to ${id}`);
    return findControlReply(desktop.emitted, id);
  };
}

/** Desktop's `stop_task` of a row, answered. */
function stopTaskOver(desktop: Desktop & { readonly logs: readonly string[] }): StopTask {
  const control = controlOver(desktop);
  return async (taskId: string, requestId = `stop-${taskId}`, answer?: Picked): Promise<JsonRecord> => {
    const request = wireObject([
      ["subtype", "stop_task"],
      ["task_id", taskId],
    ]);
    const reply = await control(requestId, request, answer);
    return { ...reply, outcome: stopOutcomeIn(desktop.logs, requestId) };
  };
}

export type { StopTask };
export { answerStopQuestion, controlOver, openStopQuestion, saidBy, stopQuestionsIn, stopTaskOver };
