/*
 * What Desktop is told when the launcher closes what a stopped program left open (`pipe-open-turn.service.ts`), worded
 * by what stopped it, so that each says what happened: a model change, a clear, a restart of the program the session
 * was on after its replacement could not be started or did not take the switch, a replacement that took over and
 * stopped at once, or a session left with neither. A model change is worded so it holds whether or not the program
 * started for it then takes the switch.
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
    turn: "This turn was stopped to switch models.",
    unanswered: "The session was switching models before the program answered, so this was not done.",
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
 * The words when a replacement took over and then stopped at once. A clear it took over was made, and is not called
 * undone. A model change stands only once the program takes the switch, which this one never did, so the model is
 * said unchanged. What the program never answered ended with the session.
 */
function stoppedAtOnceWords(model: string, by: Exclude<ReplacedBy, "restart">): ClosingWords {
  if (by === "clear") {
    const stopped = `The conversation was cleared on a new program for ${model}, but that program stopped taking input as soon as it started`;
    return {
      turn: `${stopped}, so this turn was stopped and the session ended.`,
      unanswered: `${stopped}, so the session ended before this was answered.`,
    };
  }
  const stopped = `The program for ${model} stopped as soon as it started`;
  return {
    turn: `${stopped}, so this turn was stopped, the model was not changed and the session ended.`,
    unanswered: `${stopped}, so the model was not changed and the session ended.`,
  };
}

/** How a seat that could start no program after stopping its own ends: why it stopped it, and what `line` is told. */
interface UnstartedEnding {
  readonly model: string;
  readonly by: Exclude<ReplacedBy, "restart">;
  /** Lines that answer `line` once what the stopped program left is closed, when it is no request to answer. */
  readonly answer?: readonly string[] | undefined;
  /** Whether the replacement took over before it stopped, so the change was made: it is then not said undone. */
  readonly hasTakenOver?: boolean | undefined;
  /**
   * Whether the program started for `model` did not take the switch and the program before it could not be started
   * again: `line` was answered already, and Desktop is told the session ended.
   */
  readonly hasNoWayBack?: boolean | undefined;
}

/** The words a seat that ends as `ending` says leaves Desktop with. */
function endingWords(ending: UnstartedEnding): ClosingWords {
  if (ending.hasNoWayBack === true) {
    const ended = `The session ended because neither the program for ${ending.model} nor the program before it could continue`;
    return { turn: `${ended}.`, unanswered: `${ended}, so this was not done.` };
  }
  if (ending.hasTakenOver === true) {
    return stoppedAtOnceWords(ending.model, ending.by);
  }
  return unstartedWords(ending.model, ending.by);
}

/** What Desktop's switch to `model` is answered when the program started for it ended before it answered. */
function endedUnansweredWords(model: string): string {
  return `The program for ${model} stopped before it took the switch, so the model was not changed.`;
}

export type { ClosingWords, ReplacedBy, UnstartedEnding };
export { endedUnansweredWords, endingWords, replacedWords, unstartedWords };
