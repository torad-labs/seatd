import { resultOf, type TraceEvent } from "./_acp-model-trace.ts";
import type { Violation } from "./_acp-session-invariants.ts";

/*
 * What a Stop owes the messages a person sent before it, read from a run's trace for the session model's flow checks
 * (`_acp-session-flow-checks.ts`). Desktop's `interrupt` while no Desktop turn is open reaches every message Desktop
 * sent that `agy` has not been given: the translator may answer each with one result saying it was stopped (stop
 * reason `cancelled`), and must when nothing of `agy`'s runs, wherever the message waits (#119): no prompt of `agy`'s
 * is unanswered and no turn `agy` began itself may be open. A turn `agy` began itself is taken as open from its first
 * message, thought or tool call while `agy` answers no prompt (outside a Desktop turn, or as one ends) until a result
 * naming no message or the next prompt, which ends it; so the answer is required only when that turn surely ended. A
 * message answered so is never given to `agy`; one sent after the Stop is not reached. A request Desktop sends again
 * under an id it used reaches the messages too, and owes nothing more.
 */

/** The updates that begin a turn `agy` takes on its own (`SELF_TURN_TRIGGERS`). */
const SELF_TURN_UPDATES: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
]);

/** A result Desktop got outside any turn: the message it names, and whether it says the message was stopped. */
interface ResultSeen {
  readonly uuid: string;
  readonly isStopped: boolean;
}

/** Desktop's side of the session at one event: whether a Desktop turn is open, and the messages not accounted for. */
interface DesktopView {
  readonly isTurnOpen: boolean;
  unsent(): readonly string[];
}

interface StopLedger {
  /** Messages answered as stopped. */
  readonly stopped: ReadonlySet<string>;
  /** Messages a Stop reached while nothing of `agy`'s ran, which must be answered as stopped. */
  readonly owed: ReadonlySet<string>;
  /** Follows `agy`'s prompts and its own turns, and takes Desktop's Stop while no Desktop turn is open. */
  note(event: TraceEvent, desktop: DesktopView): void;
  /**
   * Takes a result outside any turn as its message's stopped answer when a Stop reached the message and nothing else
   * settled it (`isAccounted`); false for any other.
   */
  isStoppedAnswer(result: ResultSeen, isAccounted: boolean): boolean;
  /** A prompt carrying `message`, which a Stop answered, or reached while nothing of `agy`'s ran. */
  promptViolations(message: string): readonly Violation[];
  /** At the end: each message owed a stopped answer that nothing settled (`isSettled`) and never got one. */
  endViolations(isSettled: (message: string) => boolean): readonly Violation[];
}

/** Whether `agy` may be running something of its own or the person's: an unanswered prompt, or its own turn. */
function createAgyActivity(): { note(event: TraceEvent, isTurnOpen: boolean): void; isIdle(): boolean } {
  const unanswered = new Set<number>();
  let isOwnTurnOpen = false;
  return {
    note: (event: TraceEvent, isTurnOpen: boolean): void => {
      if (event.kind === "prompt") {
        unanswered.add(event.prompt);
        isOwnTurnOpen = false;
      } else if (event.kind === "prompt_end") {
        unanswered.delete(event.prompt);
      } else if (event.kind === "update" && SELF_TURN_UPDATES.has(event.update)) {
        isOwnTurnOpen ||= !isTurnOpen || unanswered.size === 0;
      } else if (event.kind === "frame" && resultOf(event.line)?.uuid === null) {
        isOwnTurnOpen = false;
      }
    },
    isIdle: (): boolean => unanswered.size === 0 && !isOwnTurnOpen,
  };
}

function createStopLedger(): StopLedger {
  const agy = createAgyActivity();
  const controlIds = new Set<string>();
  const reached = new Set<string>();
  const owed = new Set<string>();
  const stopped = new Set<string>();
  const reachAll = (messages: readonly string[], isOwing: boolean): void => {
    for (const message of messages) {
      reached.add(message);
      if (isOwing) {
        owed.add(message);
      }
    }
  };
  return {
    stopped,
    owed,
    note: (event: TraceEvent, desktop: DesktopView): void => {
      agy.note(event, desktop.isTurnOpen);
      if (event.kind === "control" && event.request.subtype === "interrupt" && !desktop.isTurnOpen) {
        reachAll(desktop.unsent(), agy.isIdle() && !controlIds.has(event.id));
      }
      if (event.kind === "control") {
        controlIds.add(event.id);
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
      let subject = "a message reached by a Stop while agy was idle, given to agy";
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
          invariant: "a message a Stop reached while agy was idle gets one result saying it was stopped",
          subject: "a message reached by a Stop while agy was idle, never answered",
          about: message,
        })),
  };
}

export type { DesktopView, StopLedger };
export { createStopLedger };
