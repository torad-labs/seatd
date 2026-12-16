import type { TraceEvent } from "./_acp-model-trace.ts";
import type { Violation } from "./_acp-session-invariants.ts";

/*
 * What a Stop owes the messages a person sent before it, read from a run's trace for the session model's flow checks
 * (`_acp-session-flow-checks.ts`). Desktop's `interrupt` while no Desktop turn is open reaches every message Desktop
 * sent that `agy` has not been given: the translator may answer each with one result saying it was stopped (stop
 * reason `cancelled`), and must when no `agy` had opened at the Stop, the message waiting behind an open of `agy`
 * (#119). A message answered so is never given to `agy`; one sent after the Stop is not reached. Whether a turn `agy`
 * began itself is open is not read here, so with an `agy` open the answer is allowed and not required.
 */

/** A result Desktop got outside any turn: the message it names, and whether it says the message was stopped. */
interface ResultSeen {
  readonly uuid: string;
  readonly isStopped: boolean;
}

interface StopLedger {
  /** Messages answered as stopped. */
  readonly stopped: ReadonlySet<string>;
  /** Messages a Stop reached while no `agy` had opened, which must be answered as stopped. */
  readonly owed: ReadonlySet<string>;
  /**
   * Follows the launches of `agy` that answered their open, and takes Desktop's Stop: `unsent` gives the messages
   * Desktop sent that are not accounted for, and is asked only for a Stop while no Desktop turn is open.
   */
  note(event: TraceEvent, unsent: () => readonly string[] | undefined): void;
  /**
   * Takes a result outside any turn as its message's stopped answer when a Stop reached the message and nothing else
   * settled it (`isAccounted`); false for any other.
   */
  isStoppedAnswer(result: ResultSeen, isAccounted: boolean): boolean;
  /** A prompt carrying `message`, which a Stop answered, or reached while no `agy` had opened. */
  promptViolations(message: string): readonly Violation[];
  /** At the end: each message owed a stopped answer that nothing settled (`isSettled`) and never got one. */
  endViolations(isSettled: (message: string) => boolean): readonly Violation[];
}

function createStopLedger(): StopLedger {
  const opened = new Set<number>();
  const reached = new Set<string>();
  const owed = new Set<string>();
  const stopped = new Set<string>();
  const reachAll = (messages: readonly string[]): void => {
    for (const message of messages) {
      reached.add(message);
      if (opened.size === 0) {
        owed.add(message);
      }
    }
  };
  return {
    stopped,
    owed,
    note: (event: TraceEvent, unsent: () => readonly string[] | undefined): void => {
      if (event.kind === "opened") {
        opened.add(event.launch);
      } else if (event.kind === "exited" || event.kind === "closed") {
        opened.delete(event.launch);
      } else if (event.kind === "control" && event.request.subtype === "interrupt") {
        reachAll(unsent() ?? []);
      }
    },
    isStoppedAnswer: (result: ResultSeen, isAccounted: boolean): boolean => {
      if (!result.isStopped || isAccounted || !reached.has(result.uuid)) {
        return false;
      }
      stopped.add(result.uuid);
      return true;
    },
    promptViolations: (message: string): readonly Violation[] => {
      if (!(stopped.has(message) || owed.has(message))) {
        return [];
      }
      let subject = "a message reached by a Stop while agy opened, given to agy";
      if (stopped.has(message)) {
        subject = "a message answered as stopped, given to agy";
      }
      return [
        {
          invariant: "a message a Stop reached before agy was given it never reaches agy",
          subject,
          about: message,
        },
      ];
    },
    endViolations: (isSettled: (message: string) => boolean): readonly Violation[] =>
      [...owed]
        .filter((message) => !(stopped.has(message) || isSettled(message)))
        .map((message) => ({
          invariant: "a message a Stop reached while agy opened gets one result saying it was stopped",
          subject: "a message reached by a Stop while agy opened, never answered",
          about: message,
        })),
  };
}

export type { StopLedger };
export { createStopLedger };
