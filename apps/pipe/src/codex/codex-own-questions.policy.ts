import type { JsonRecord } from "../acp/acp.types.ts";
import { arrayField, recordField } from "../acp/acp-json.policy.ts";
import type { CodexAsk } from "./codex-asks.types.ts";
import { questionAskOf } from "./codex-questions.policy.ts";

/*
 * The questions the session itself asks the person: whether to stop a whole turn for a step that stops only with it
 * (`codex-stop-step.service.ts`), and whether to restart Codex while it still runs something (`codex-restart.service.ts`).
 * They are asked as Codex's own questions are, so no permission mode answers them.
 */

const QUESTION = "own";
const STOP_THE_TURN = "Stop the turn";
const RESTART_NOW = "Restart now";
const END_EVERYTHING = "End everything";

function ownQuestionOf(question: {
  readonly header: string;
  readonly question: string;
  readonly options: readonly { readonly label: string; readonly description: string }[];
}): CodexAsk {
  return questionAskOf({ questions: [{ id: QUESTION, ...question }] });
}

/** Whether the person chose the option `label`, from their answer to a question made here. */
function isChosen(answer: JsonRecord, label: string): boolean {
  return arrayField(recordField(recordField(answer, "answers"), QUESTION), "answers").includes(label);
}

/** The session asks whether to stop a turn for a step that stops only with it. */
function stopTurnAskOf(whose: "turn" | "subagent"): CodexAsk {
  let question = "This can only stop with the whole turn. Stop the turn?";
  if (whose === "subagent") {
    question = "This can only stop with the whole turn of the subagent that runs it. Stop that turn?";
  }
  return ownQuestionOf({
    header: "Stop",
    question,
    options: [
      { label: STOP_THE_TURN, description: "Everything else the turn is doing stops too" },
      { label: "Leave it running", description: "Nothing is stopped" },
    ],
  });
}

function isTurnStopChosen(answer: JsonRecord): boolean {
  return isChosen(answer, STOP_THE_TURN);
}

/** The session asks whether to restart Codex now, which ends what it still runs, each named as the person is told it. */
function restartAskOf(running: Iterable<string>): CodexAsk {
  const names = [...running].join(", ");
  return ownQuestionOf({
    header: "Restart",
    question: `Codex has to restart to change its connectors, which ends what it still runs: ${names}. Restart it now?`,
    options: [
      { label: "Wait", description: "Codex restarts by itself once what it runs has ended." },
      { label: RESTART_NOW, description: "What is named here is ended, and the change is made now." },
      {
        label: END_EVERYTHING,
        description:
          "Everything Codex runs is ended, also what it starts before it restarts, and the change is made now.",
      },
    ],
  });
}

/** What the person chose: to end what the question named, to end whatever runs, or, by any other answer, to wait. */
function restartAnswerOf(answer: JsonRecord): "restart" | "everything" | "wait" {
  if (isChosen(answer, END_EVERYTHING)) {
    return "everything";
  }
  if (isChosen(answer, RESTART_NOW)) {
    return "restart";
  }
  return "wait";
}

export { isTurnStopChosen, restartAnswerOf, restartAskOf, stopTurnAskOf };
