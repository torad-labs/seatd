/*
 * What Desktop is told when the launcher closes what a stopped program left open (`pipe-open-turn.service.ts`), worded
 * by what stopped it, so that each says what happened: a model change, a clear, a restart of the program the session
 * was on after its replacement could not be started, or a replacement that took over and stopped at once.
 */

/** What replaced a program under the seat: a model change, a clear, or the program before them, started again. */
type ReplacedBy = "modelChange" | "clear" | "restart";

/** What Desktop is told when the launcher closes what a stopped program left open. */
interface ClosingWords {
  /** The `result` that ends an open turn. */
  readonly turn: string;
  /** The error that answers a request of Desktop's the program never answered. */
  readonly unanswered: string;
}

function replacedWords(by: ReplacedBy): ClosingWords {
  if (by === "clear") {
    return {
      turn: "The conversation was cleared while this turn was running, so the turn was stopped.",
      unanswered: "The conversation was cleared before the program answered, so it was not done.",
    };
  }
  if (by === "restart") {
    return {
      turn: "The program was restarted while this turn was running, so the turn was stopped.",
      unanswered: "The program was restarted before it answered, so it was not done.",
    };
  }
  return {
    turn: "The model was changed while this turn was running, so the turn was stopped.",
    unanswered: "The model was changed before the program answered, so it was not done.",
  };
}

/** The words when no program could be started after the running one was stopped for `by`, and the seat ends. */
function unstartedWords(model: string, by: Exclude<ReplacedBy, "restart">): ClosingWords {
  const unstarted = `The program for ${model} could not be started`;
  let left = "the model was not changed";
  if (by === "clear") {
    left = "the conversation was not cleared";
  }
  return {
    turn: `${unstarted}, so the turn was stopped and ${left}.`,
    unanswered: `${unstarted}, so this was not done.`,
  };
}

/**
 * The words when a replacement took over, so the change it was started for was made, and then stopped at once: a
 * model change made is not called undone, and what the program never answered ended with the session.
 */
function stoppedAtOnceWords(model: string, by: Exclude<ReplacedBy, "restart">): ClosingWords {
  let made = `The model was changed to ${model}`;
  if (by === "clear") {
    made = `The conversation was cleared on a new program for ${model}`;
  }
  const stopped = `${made}, but that program stopped taking input as soon as it started`;
  return {
    turn: `${stopped}, so this turn was stopped and the session ended.`,
    unanswered: `${stopped}, so the session ended before this was answered.`,
  };
}

export type { ClosingWords, ReplacedBy };
export { replacedWords, stoppedAtOnceWords, unstartedWords };
