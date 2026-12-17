import { resultOf, type TraceEvent } from "./_acp-model-trace.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import {
  createTurnStops,
  noteTurnStop,
  settleGivenBack,
  turnStopEndViolations,
  turnStopPromptViolations,
} from "./_acp-session-turn-stop-checks.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * What a Stop owes the messages a person sent before it, read from a run's trace for the session model's flow checks
 * (`_acp-session-flow-checks.ts`). Desktop's `interrupt` while no Desktop turn is open reaches every message Desktop
 * sent that `agy` has not been given: the translator may answer each with one result saying it was stopped (stop
 * reason `cancelled`), and must when nothing runs, wherever the message waits (#119): Desktop is shown the session
 * idle, no prompt of `agy`'s is unanswered and no turn `agy` began itself may be open.
 * - Desktop shown the session running (`session_state_changed`) has a turn under way: a Stop then is that turn's.
 * - A turn `agy` began itself is taken as open from its first message, thought or tool call while `agy` answers no
 *   prompt (outside a Desktop turn, or as one ends) until a result naming no message or the next prompt, which ends
 *   it; so the answer is required only when that turn surely ended.
 * A message answered so is never given to `agy`; one sent after the Stop is not reached. One `agy` refused or lost and
 * the translator holds to give again may be answered so too, and is then told. A request Desktop sends again under an
 * id it used reaches the messages too, and owes nothing more. What a Stop while a Desktop turn is open owes that turn
 * is in `_acp-session-turn-stop-checks.ts`.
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

/** Desktop's side of the session at one event: the message whose turn is open, and the messages not accounted for. */
interface DesktopView {
  readonly opener: string | undefined;
  unsent(): readonly string[];
  /** Messages `agy` refused or lost, which the translator may give it again: a Stop may answer them, owing none. */
  givenBack(): readonly string[];
}

interface StopLedger {
  /** Messages answered as stopped. */
  readonly stopped: ReadonlySet<string>;
  /** Messages a Stop reached while nothing of `agy`'s ran, which must be answered as stopped. */
  readonly owed: ReadonlySet<string>;
  /** What the turns a Stop ended broke, as their results came. */
  readonly found: readonly Violation[];
  /** Follows `agy`'s prompts and its own turns, and takes Desktop's Stop, a turn's or the waiting messages'. */
  note(event: TraceEvent, desktop: DesktopView): void;
  /**
   * Takes a result outside any turn as its message's stopped answer when a Stop reached the message and Desktop was
   * told nothing else of it (`isTold`); false for any other.
   */
  isStoppedAnswer(result: ResultSeen, isTold: boolean): boolean;
  /** A prompt carrying `message`, which a Stop answered, reached while nothing of `agy`'s ran, or ended the turn of. */
  promptViolations(message: string): readonly Violation[];
  /** At the end: each message owed a stopped answer that nothing settled (`isSettled`) and never got one. */
  endViolations(isSettled: (message: string) => boolean): readonly Violation[];
  /** The turn `opener` opened ended with no result, its message given back to the queue (`settleGivenBack`). */
  givenBack(opener: string): void;
}

/** The state `event` shows Desktop the session in (`session_state_changed`), if it shows one. */
function shownStateOf(event: TraceEvent): string | undefined {
  if (
    event.kind !== "frame" ||
    event.line.type !== "system" ||
    event.line.subtype !== "session_state_changed"
  ) {
    return undefined;
  }
  return stringField(event.line, "state");
}

/**
 * Whether something may be running: a turn Desktop is shown under way, an unanswered prompt, or a turn `agy` began
 * itself.
 */
function createAgyActivity(): { note(event: TraceEvent, isTurnOpen: boolean): void; isIdle(): boolean } {
  const unanswered = new Set<number>();
  let isOwnTurnOpen = false;
  let shown = "idle";
  return {
    note: (event: TraceEvent, isTurnOpen: boolean): void => {
      shown = shownStateOf(event) ?? shown;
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
    isIdle: (): boolean => shown === "idle" && unanswered.size === 0 && !isOwnTurnOpen,
  };
}

function unansweredViolations(messages: readonly string[]): readonly Violation[] {
  return messages.map(
    (message): Violation => ({
      invariant: "a message a Stop reached while agy was idle gets one result saying it was stopped",
      subject: "a message reached by a Stop while agy was idle, never answered",
      about: message,
    }),
  );
}

function createStopLedger(): StopLedger {
  const agy = createAgyActivity();
  const controlIds = new Set<string>();
  const reached = new Set<string>();
  const owed = new Set<string>();
  const stopped = new Set<string>();
  const turns = createTurnStops(stopped);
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
    found: turns.found,
    note: (event: TraceEvent, desktop: DesktopView): void => {
      const isTurnOpen = desktop.opener !== undefined;
      agy.note(event, isTurnOpen);
      noteTurnStop(turns, event, desktop.opener);
      if (event.kind === "control" && event.request.subtype === "interrupt" && !isTurnOpen) {
        reachAll(desktop.unsent(), agy.isIdle() && !controlIds.has(event.id));
        reachAll(desktop.givenBack(), false);
      }
      if (event.kind === "control") {
        controlIds.add(event.id);
      }
    },
    isStoppedAnswer: (result: ResultSeen, isTold: boolean): boolean => {
      const isReached = reached.has(result.uuid) || turns.owedSteers.has(result.uuid);
      if (!result.isStopped || isTold || !isReached) {
        return false;
      }
      stopped.add(result.uuid);
      return true;
    },
    promptViolations: (message: string): readonly Violation[] => {
      if (!(stopped.has(message) || owed.has(message))) {
        return turnStopPromptViolations(turns, message);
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
    endViolations: (isSettled: (message: string) => boolean): readonly Violation[] => [
      ...unansweredViolations([...owed].filter((message) => !(stopped.has(message) || isSettled(message)))),
      ...turnStopEndViolations(turns),
    ],
    givenBack: (opener: string): void => settleGivenBack(turns, opener),
  };
}

export type { DesktopView, StopLedger };
export { createStopLedger };
