import { describeError } from "./acp-error.policy.ts";
import { askOwnQuestion } from "./acp-own-question.service.ts";
import type { CommandStopResult, StopSignal } from "./acp-session-deps.types.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { CommandStopVerdict } from "./acp-session-stop.policy.ts";

/*
 * What the person decides of a command their Stop did not end, on a question card (`acp-own-question.service.ts`):
 * - one signalled before and still running, or one that may have been: whether it is asked to end once more, ended at
 *   once with what it has not saved lost, or left running. What they choose is sent to the group verified anew;
 * - one whose processes cannot be proven to be its: nothing is signalled, on any answer. Whoever holds it is asked to
 *   end it (`OtherWay`), or it is left running.
 *
 * The Stop is answered once they chose, with success whatever they chose, since it was done. Desktop waits only so
 * long: a Stop they have not decided by then is answered with success too, and the question stays (`madeInTime`,
 * `acp-stop-answer.service.ts`). Meanwhile the row is listed as running, another Stop of the same launch joins the
 * question, and the question is withdrawn once the command or its row has ended by itself. One the person closed
 * without choosing leaves the command as it was, and the next Stop asks again.
 */

/** Who else can end a command seatd-pipe may not signal, as the person is offered it. */
interface OtherWay {
  readonly label: string;
  readonly description: string;
  /** What came of it when the row had not ended after a while. */
  readonly outcome: "asked" | "interrupted";
  /** Whether the row ended soon after. */
  make(): Promise<boolean>;
}

/** A Stop of one launch, as the row's holder makes it. */
interface CommandToStop {
  /** The launch, or the row when no launch is known: presses with the same one are one Stop. */
  readonly key: string;
  readonly description: string;
  readonly otherWay: OtherWay;
  /** `true` once the row has ended; none for a row nothing else ends. */
  readonly rowEnds?: Promise<boolean> | undefined;
  stop(again: StopSignal): Promise<CommandStopResult>;
  relist(): void;
}

/** What a Stop came to: what seatd-pipe did or found of the command last, and what is answered. */
interface CommandStopped {
  readonly result: CommandStopResult;
  readonly outcome: CommandStopVerdict;
  /** Whether the person chose what became of it. */
  readonly isChosen: boolean;
}

const AGAIN = "Ask it to end again";
const NOW = "End it now";
const LEAVE = "Leave it running";

const LEFT = { label: LEAVE, description: "Nothing is sent to it" } as const;
const FORCED: readonly { readonly label: string; readonly description: string }[] = [
  { label: AGAIN, description: "Sends SIGTERM once more, so it can still save its work" },
  { label: NOW, description: "Sends SIGKILL: what it has not saved is lost" },
  LEFT,
];

/** The Stops the person is being asked about, or whose choice is being carried out, by session and launch. */
const asking = new WeakMap<AcpSessionState, Map<string, Promise<CommandStopped>>>();

/** Whether the Stop needs the person: it ended nothing, and no signal it sent is still to take effect. */
function needsPerson(result: CommandStopResult): boolean {
  if (result.outcome === "pending") {
    return result.isEarlier;
  }
  return result.outcome !== "stopped" && result.outcome !== "none";
}

function questionOf(
  { outcome }: CommandStopResult,
  { description, otherWay }: CommandToStop,
): { readonly question: string; readonly choices: typeof FORCED } {
  if (outcome === "pending") {
    return {
      question: `"${description}" was asked to end and still runs. What should happen to it?`,
      choices: FORCED,
    };
  }
  if (outcome === "uncertain") {
    return {
      question: `"${description}" still runs, and it is not known whether it was asked to end before. What should happen to it?`,
      choices: FORCED,
    };
  }
  return {
    question: `Seatd cannot tell which processes are those of "${description}", so it ended none. What should happen to it?`,
    choices: [otherWay, LEFT],
  };
}

/** Asks, unless the command or its row ends first: `hasEnded` then, and no choice. */
async function choiceOf(
  state: AcpSessionState,
  stop: CommandToStop,
  result: CommandStopResult,
): Promise<{ readonly choice: string | undefined; readonly hasEnded: boolean }> {
  const ended = new AbortController();
  const note = (hasEnded: boolean): void => {
    if (hasEnded) {
      ended.abort();
    }
  };
  const unread = (error: unknown): void =>
    state.deps.log(
      `seatd-pipe: could not follow the end of a command being stopped: ${describeError(error)}`,
    );
  void stop.rowEnds?.then(note, unread);
  if ("ended" in result) {
    void result.ended.then(note, unread);
  }
  stop.relist();
  const choice = await askOwnQuestion(state, { ...questionOf(result, stop), signal: ended.signal });
  return { choice, hasEnded: ended.signal.aborted };
}

async function decide(
  state: AcpSessionState,
  result: CommandStopResult,
  stop: CommandToStop,
): Promise<CommandStopped> {
  if (!needsPerson(result)) {
    return { result, outcome: result.outcome, isChosen: false };
  }
  const { choice, hasEnded } = await choiceOf(state, stop, result);
  if (choice === AGAIN || choice === NOW) {
    let signal: StopSignal = "SIGTERM";
    if (choice === NOW) {
      signal = "SIGKILL";
    }
    const made = await decide(state, await stop.stop(signal), stop);
    return { ...made, isChosen: true };
  }
  if (choice === stop.otherWay.label) {
    if (await stop.otherWay.make()) {
      return { result, outcome: "stopped", isChosen: true };
    }
    return { result, outcome: stop.otherWay.outcome, isChosen: true };
  }
  if (choice !== undefined) {
    return { result, outcome: "left", isChosen: true };
  }
  if (!hasEnded) {
    return { result, outcome: result.outcome, isChosen: false };
  }
  // An exit is the Stop's doing only where a signal is known to have been sent.
  if (result.outcome === "pending") {
    return { result, outcome: "stopped", isChosen: false };
  }
  return { result, outcome: "none", isChosen: false };
}

/** What becomes of a command after a Stop of it came to `result`. */
async function finishCommandStop(
  state: AcpSessionState,
  result: CommandStopResult,
  stop: CommandToStop,
): Promise<CommandStopped> {
  if (!needsPerson(result)) {
    return { result, outcome: result.outcome, isChosen: false };
  }
  const open = asking.get(state) ?? new Map<string, Promise<CommandStopped>>();
  asking.set(state, open);
  let decided = open.get(stop.key);
  if (decided === undefined) {
    decided = decide(state, result, stop).finally((): void => {
      open.delete(stop.key);
    });
    open.set(stop.key, decided);
  }
  return await decided;
}

export type { CommandStopped, CommandToStop, OtherWay };
export { finishCommandStop };
