import type { LauncherQuestion } from "./pipe-own-questions.service.ts";

/*
 * How the person is asked about a change that would end what the running program still runs
 * (`pipe-switch-consent.service.ts`), in the words of the Codex translator's own question before a restart.
 */

type RunningNames = ReadonlyMap<string, string>;

/** A question about a change, and the one answer that makes it now. */
interface ChangeQuestion extends LauncherQuestion {
  readonly now: string;
}

function namesOf(running: RunningNames): string {
  return [...running.values()].join(", ");
}

function modelQuestionOf(model: string, running: RunningNames): ChangeQuestion {
  const now = "Switch now";
  return {
    header: "Switch",
    question: `Switching to ${model} starts another program, which ends what this one still runs: ${namesOf(running)}. Switch now?`,
    options: [
      {
        label: "Wait",
        description:
          "The model is switched by itself once what runs has ended. Until then the session goes on with the model it has.",
      },
      { label: now, description: "What still runs is ended, and the model is switched now." },
    ],
    now,
  };
}

function clearQuestionOf(running: RunningNames): ChangeQuestion {
  const now = "Clear now";
  return {
    header: "Clear",
    question: `Clearing the conversation starts the program again, which ends what it still runs: ${namesOf(running)}. Clear now?`,
    options: [
      {
        label: "Wait",
        description:
          "The conversation is cleared by itself once what runs has ended. Messages sent until then wait for that.",
      },
      { label: now, description: "What still runs is ended, and the conversation is cleared now." },
    ],
    now,
  };
}

/** What a held change waits for, said to whoever asked for it from outside the session; `isAsked` while its question is open. */
function waitingWords(running: RunningNames, isAsked: boolean): string {
  const waits = `the session first waits for what its program still runs to end: ${namesOf(running)}`;
  if (isAsked) {
    return `${waits}. The person is asked in the session whether to end it now, and "seatd answer" can answer too`;
  }
  return waits;
}

export type { ChangeQuestion, RunningNames };
export { clearQuestionOf, modelQuestionOf, waitingWords };
