import type { PromptEnding } from "./_acp-model-trace.ts";
import type { Violation } from "./_acp-session-invariants.ts";

/*
 * What a Desktop turn's `result` must say, from Desktop's side: whether the person's messages were done. Claude Code,
 * which Desktop was built against, ends a turn the person stopped with an error result (`is_error: true`,
 * `error_during_execution`, `errors: ["interrupted"]`, fixtures/desktop-cli-protocol/desktop-session.corpus.jsonl,
 * the second turn), and a finished one with a success. Beyond that the contract says nothing about failures, so the
 * rule kept is the least a person must see: a message of theirs `agy` never took is either given to `agy` again or
 * its turn says it failed. `agy`'s own word on each prompt decides what happened to it:
 * - `done` (`stopReason` other than `cancelled`): `agy` did it;
 * - `cancelled`: `agy` stopped; when that is the turn's last prompt `agy` took, the turn was stopped. A message steered
 *   into the turn that `agy`'s transcript never showed it read was not taken: `agy` keeps it unread and reads it with
 *   the next prompt of its conversation, so it is given again, as a message `agy` never took is, or its turn's result
 *   is an error;
 * - `refused`: `agy` never took it, whichever refusal it was (`isPromptNotAdmitted` decides only whether the
 *   translator may retry, which the "given again" here covers);
 * - `ended`: `agy` ended before answering, so whether it took the prompt is unknown, and the person must be told
 *   unless it is given again, or a later `agy` on the conversation, which reads first what the one before kept unread,
 *   read it (its transcript shows it, or it finished a turn while it still held it unread).
 * The translator was read only to learn which endings exist. Each turn is judged on the endings it had when its result
 * was written; a message is given again when a later turn gives it to `agy`, or a later prompt of the same turn does.
 * A message Desktop withdrew, or was told by an error result of its own could not run, needs neither.
 */

interface TurnPrompt {
  readonly prompt: number;
  readonly message: string;
}

interface Turn {
  readonly opener: string;
  /** The prompts given to `agy` while the turn ran, in order, the opening one first. */
  readonly prompts: TurnPrompt[];
  /** Whether any of `agy`'s work in the turn reached Desktop (`isAgentWorkFrame`). */
  hasShownWork: boolean;
  /** Whether the turn's result was an error, and how each of its prompts had ended when it was written. */
  closed:
    | { readonly isError: boolean; readonly endings: ReadonlyMap<number, PromptEnding | undefined> }
    | undefined;
}

/**
 * The run's turns, the messages Desktop withdrew or was told could not run, those `agy` was seen to read, and those a
 * later `agy` read from the copy the one before it kept unread.
 */
interface History {
  readonly turns: readonly Turn[];
  readonly told: ReadonlySet<string>;
  readonly read: ReadonlySet<string>;
  readonly readLater: ReadonlySet<string>;
  /** Messages first given before `agy`'s transcript showed any read, taken as `agy`'s when given. */
  readonly unwatched: ReadonlySet<string>;
}

const NOT_TAKEN: ReadonlySet<PromptEnding | undefined> = new Set(["refused", "ended"]);
const INVARIANT = "a message agy refused or lost is given to it again, or its turn's result is an error";

/** Each message's last prompt in the turn, in the order the turn first gave them. */
function lastPrompts(turn: Turn): readonly TurnPrompt[] {
  const last = new Map<string, TurnPrompt>();
  for (const prompt of turn.prompts) {
    last.delete(prompt.message);
    last.set(prompt.message, prompt);
  }
  return [...last.values()];
}

function isSeenTo(history: History, after: number, message: string): boolean {
  const isGivenLater = history.turns
    .slice(after + 1)
    .some((later) => later.prompts.some((prompt) => prompt.message === message));
  return isGivenLater || history.told.has(message);
}

/** The messages of turn `at` that `agy` never took and that nothing more was done about, with their endings. */
function untaken(
  history: History,
  at: number,
): readonly { readonly message: string; readonly ending: string }[] {
  const turn = history.turns[at];
  const endings = turn?.closed?.endings;
  if (turn === undefined || endings === undefined) {
    return [];
  }
  return lastPrompts(turn)
    .filter((prompt) => isUntaken(history, turn, prompt) && !isSeenTo(history, at, prompt.message))
    .map((prompt) => ({ message: prompt.message, ending: endings.get(prompt.prompt) ?? "" }));
}

/** `agy` refused or lost the prompt, or was stopped before it read the steered message the prompt carried. */
function isUntaken(history: History, turn: Turn, prompt: TurnPrompt): boolean {
  const ending = turn.closed?.endings.get(prompt.prompt);
  const isSteer = prompt.message !== turn.opener;
  if (ending === "ended" && history.readLater.has(prompt.message)) {
    return false;
  }
  const isHeldForRead = !history.unwatched.has(prompt.message);
  return (
    NOT_TAKEN.has(ending) ||
    (ending === "cancelled" && isSteer && isHeldForRead && !history.read.has(prompt.message))
  );
}

/** How the last prompt `agy` took in the turn ended: what the turn's own end was. */
function turnEnding(turn: Turn): PromptEnding | undefined {
  const endings = turn.closed?.endings;
  const taken = turn.prompts.filter((prompt) => endings?.get(prompt.prompt) !== "refused").at(-1);
  if (taken === undefined) {
    return undefined;
  }
  return endings?.get(taken.prompt);
}

function untakenViolations(history: History, at: number): readonly Violation[] {
  const turn = history.turns[at];
  if (turn?.closed === undefined || turn.closed.isError) {
    return [];
  }
  return untaken(history, at).map(({ message, ending }) => {
    let which = "a steered message";
    if (message === turn.opener) {
      which = "the opening message";
    }
    let what = "lost";
    if (ending === "refused") {
      what = "refused";
    } else if (ending === "cancelled") {
      what = "was stopped before reading";
    }
    return {
      invariant: INVARIANT,
      subject: `${which} agy ${what}, in a turn that ended as a success`,
      about: message,
    };
  });
}

function endingViolations(history: History, at: number): readonly Violation[] {
  const turn = history.turns[at];
  if (turn?.closed === undefined) {
    return [];
  }
  const ending = turnEnding(turn);
  if (ending === "cancelled" && !turn.closed.isError) {
    return [
      {
        invariant: "a turn agy stopped ends with an error result, as Claude Code's does",
        subject: "a turn agy ended as cancelled, reported as a success",
        about: turn.opener,
      },
    ];
  }
  if (ending === "done" && turn.closed.isError && untaken(history, at).length === 0) {
    return [
      {
        invariant: "a turn agy finished ends with a success result",
        subject: "a turn whose every message agy did, reported as an error",
        about: turn.opener,
      },
    ];
  }
  return [];
}

/** Every closed turn's result against how `agy` ended the turn's messages; checked once the run is over. */
function outcomeViolations(history: History): readonly Violation[] {
  return history.turns.flatMap((_turn, at) => [
    ...untakenViolations(history, at),
    ...endingViolations(history, at),
  ]);
}

/** The turn Desktop has open: the last begun, until its result. One given back has none, and stays open. */
function turnAtDesktop(turns: readonly Turn[]): Turn | undefined {
  const last = turns.at(-1);
  if (last?.closed !== undefined) {
    return undefined;
  }
  return last;
}

export type { Turn };
export { outcomeViolations, turnAtDesktop };
