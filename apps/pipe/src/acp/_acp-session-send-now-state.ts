import type { PromptEnding, TraceEvent } from "./_acp-model-trace.ts";
import type { Invariant, Violation } from "./_acp-session-invariants.ts";
import { type Barrier, isWaitingAt } from "./_acp-session-send-now-barriers.ts";
import type { createAgyActivity } from "./_acp-session-stop-checks.ts";
import type { PressQueue } from "./acp-send-now.types.ts";

const INVARIANT: Invariant = "a Send now answered applied takes effect in the turn it was pressed in";
const TOO_LATE = "it was answered too late while it was the next message to run";

type PressEntry = PressQueue["queue"][number];

interface OpenTurn {
  readonly opener: string;
  isStopped: boolean;
  /** The prompt of the opening message `agy` refused or failed, until the turn gives it again. */
  refusedOpener: number | undefined;
  /** The prompts `agy` was given in the turn, and those it refused or failed. */
  readonly prompts: Set<number>;
  readonly refused: Set<number>;
  /** The turn's prompts that had ended as a stop reached an `agy` running none; undefined while no such stop came. */
  endedAtIdleStop: ReadonlySet<number> | undefined;
}

interface Pressed {
  readonly uuid: string;
  /** The messages waiting as Desktop was answered, the moved one among them. */
  readonly waiting: Set<string>;
  /** The turn owed a stop, until it is stopped. */
  owedStop: OpenTurn | undefined;
  /** Whether a stop of that turn leaves no sign but that the turn goes no further (`isReopening`). */
  isStopUnseen: boolean;
  /** Pressed with no turn open: one message already on its way to `agy` may open a turn first, if it is stopped. */
  canOneGoFirst: boolean;
  /** The turn of the message that went first, until it ends. */
  first: OpenTurn | undefined;
}

interface SendNowWalk {
  /** The trace event being walked, counted from one. */
  at: number;
  /** Where each message was sent, and each change a message sent now may not pass (`BARRIERS`). */
  readonly sentAt: Map<string, number>;
  readonly barriers: Map<string, Barrier>;
  /** The last prompt that carried each message, over the whole run. */
  readonly lastPromptOf: ReadonlyMap<string, number>;
  readonly sent: string[];
  readonly given: Set<string>;
  /** The message each prompt carried. */
  readonly carried: Map<number, string>;
  /** The launch each prompt was given to, the messages it carried, and how it ended. */
  readonly promptLaunch: Map<number, number>;
  readonly promptMessages: Map<number, readonly string[]>;
  readonly endings: Map<number, PromptEnding>;
  /** Prompts `agy` turned away at the door, saying it never took them. */
  readonly atDoor: Set<number>;
  readonly gone: Set<number>;
  /** The prompts that carried each message, first or joined, in order, and the messages a read showed. */
  readonly gives: Map<string, number[]>;
  readonly read: Set<string>;
  /** Messages that will not run as sent: answered, withdrawn, or waiting when a Stop came with no turn open. */
  readonly settled: Set<string>;
  /** Withdrawals asked for and not answered yet, by request, with the message each names. */
  readonly withdrawing: Map<string, string>;
  /** Requests Desktop sent that are not answered yet, Send now's own left out. */
  readonly unanswered: Set<string>;
  isAgyOpen: boolean;
  /** Messages whose UserPromptSubmit hooks were heard from. */
  readonly hooked: Set<string>;
  /** Messages Desktop was shown as taken in: their echo, the `isReplay` user line. */
  readonly shown: Set<string>;
  open: OpenTurn | undefined;
  /** Messages whose UserPromptSubmit hooks are deciding. */
  readonly deciding: Set<string>;
  /** Raw queue order while answering the current press, when recorded. */
  atPress?: PressQueue | undefined;
  /** Send now requests by id, with the message each names. */
  readonly asked: Map<string, string>;
  readonly agy: ReturnType<typeof createAgyActivity>;
  pressed: Pressed | undefined;
  readonly found: Violation[];
}

function report(walk: SendNowWalk, subject: string, about: string): void {
  walk.found.push({ invariant: INVARIANT, subject, about });
}

function onApplied(walk: SendNowWalk, uuid: string): void {
  const waiting = new Set(walk.sent.filter((message) => !walk.given.has(message)));
  let owedStop: OpenTurn | undefined;
  if (walk.open !== undefined && !walk.open.isStopped) {
    owedStop = walk.open;
  }
  walk.pressed = {
    uuid,
    waiting,
    owedStop,
    isStopUnseen: owedStop !== undefined && isReopening(walk, owedStop),
    canOneGoFirst: walk.open === undefined,
    first: undefined,
  };
}

/**
 * Whether the queue a press finds shows `open` over, with no result: its message waits there again, or the runner has
 * taken the next one, which it does only when the turn before is over.
 */
function isOverAtPress(open: OpenTurn, atPress: PressQueue | undefined): boolean {
  return atPress !== undefined && (atPress.taken !== undefined || atPress.queue.includes(open.opener));
}

/**
 * Whether `agy` was lost in `turn` and is being opened again to be given its message, which it was given before in
 * another turn. A stop is only marked then (`promptStop`): a turn whose message is unread ends with no result, and the
 * message goes again behind the one Send now moved. Unstopped, the turn goes on, with a prompt or a result of its own,
 * unless that `agy` is lost too, which leaves nothing of it to stop.
 */
function isReopening(walk: SendNowWalk, turn: OpenTurn): boolean {
  const isLost = [...turn.prompts].every((prompt) => walk.gone.has(walk.promptLaunch.get(prompt) ?? -1));
  const isGivenBefore = (walk.gives.get(turn.opener) ?? []).some(
    (prompt) => !(turn.prompts.has(prompt) || walk.atDoor.has(prompt)),
  );
  return isLost && isGivenBefore;
}

function isNothingTaken(turn: OpenTurn): boolean {
  return turn.prompts.size > 0 && [...turn.prompts].every((prompt) => turn.refused.has(prompt));
}

/** A stop reached `agy`. One that found it running nothing holds for the prompts that had ended, and for none later. */
function onCancel(walk: SendNowWalk, isIdle: boolean): void {
  const { open } = walk;
  if (open === undefined) {
    return;
  }
  if (isIdle) {
    open.endedAtIdleStop = new Set([...open.prompts].filter((prompt) => walk.endings.has(prompt)));
  } else {
    open.isStopped = true;
  }
}

/** Whether the stop came with nothing left of `turn` to stop: each prompt had ended, or `agy` never took it. */
function isStoppedIdle(walk: SendNowWalk, turn: OpenTurn): boolean {
  const { endedAtIdleStop } = turn;
  return (
    endedAtIdleStop !== undefined &&
    [...turn.prompts].every((prompt) => endedAtIdleStop.has(prompt) || walk.atDoor.has(prompt))
  );
}

/** Whether `turn` was stopped, or `agy` refused or failed each of its prompts, which leaves no work to stop. */
function isHalted(turn: OpenTurn): boolean {
  return turn.isStopped || isNothingTaken(turn);
}

/** Whether the stop owed to `turn` was made, or there was nothing of it left to stop. */
function isStopPaid(walk: SendNowWalk, turn: OpenTurn): boolean {
  return isHalted(turn) || isStoppedIdle(walk, turn);
}

/**
 * Whether `open` ended with no result, `agy` having let go of its message unread once more (`settleSteersAtTurnEnd`),
 * and `event` gives that message again with the next turn: joined behind the one that opens it, as no turn gives its
 * own, or opening it, once `open` was stopped, as a stopped turn gives its own no more. A turn whose `agy` was lost
 * gives its message again itself, unstopped and first in the prompt (`reviveAndResendPrompt`): it goes on.
 */
function isTurnGivenBack(open: OpenTurn, event: Extract<TraceEvent, { readonly kind: "prompt" }>): boolean {
  return event.joined?.includes(open.opener) === true || (open.isStopped && event.message === open.opener);
}

/** The turn `event` gives `message` in: the open one, or the one it opens. */
function turnOf(
  walk: SendNowWalk,
  event: Extract<TraceEvent, { readonly kind: "prompt" }>,
  message: string,
): OpenTurn {
  if (walk.open !== undefined && !isTurnGivenBack(walk.open, event)) {
    return walk.open;
  }
  return {
    opener: message,
    isStopped: false,
    refusedOpener: undefined,
    prompts: new Set(),
    refused: new Set(),
    endedAtIdleStop: undefined,
  };
}

/** Whether `message` will not run as sent, or may not, its withdrawal still to be answered. */
function isSettled(walk: SendNowWalk, message: string): boolean {
  return walk.settled.has(message) || [...walk.withdrawing.values()].includes(message);
}

/** A withdrawal answered `cancelled: true` settles its message. One refused takes nothing back: the message still runs. */
function onWithdrawalAnswered(walk: SendNowWalk, id: string, isWithdrawn: boolean): void {
  const uuid = walk.withdrawing.get(id);
  walk.withdrawing.delete(id);
  if (uuid !== undefined && isWithdrawn) {
    walk.settled.add(uuid);
  }
}

function isWaiting(walk: SendNowWalk, message: string): boolean {
  return !(walk.given.has(message) || isSettled(walk, message));
}

/**
 * Whether `agy` refused the last prompt that carried `message`, and it was that message's own. One joined behind
 * another is no refused steer: it is answered then, or given back as a message `agy` let go of unread is.
 */
function isLastGiveRefused(walk: SendNowWalk, message: string): boolean {
  const last = walk.gives.get(message)?.at(-1);
  return last !== undefined && walk.carried.get(last) === message && walk.endings.get(last) === "refused";
}

/** What a Send now may not pass: a change still queued, or a message a Stop reached, whose result comes first. */
function isBarrierAtPress(walk: SendNowWalk, entry: PressEntry): boolean {
  if (typeof entry === "string") {
    return walk.atPress?.stopped.includes(entry) === true;
  }
  const barrier = walk.barriers.get(entry.control);
  return barrier !== undefined && isWaitingAt(barrier, walk.at);
}

/** Whether `entry` of the queue is a message that still runs: no Stop and no withdrawal reached it as Desktop pressed. */
function isRunnableAtPress(walk: SendNowWalk, entry: PressEntry): boolean {
  return typeof entry === "string" && !isSettled(walk, entry) && !isReachedAtPress(walk, entry);
}

function isReachedAtPress({ atPress }: SendNowWalk, message: string): boolean {
  return atPress?.stopped.includes(message) === true || atPress?.withdrawn.includes(message) === true;
}

/** A message that will run waits before something the press may not pass. */
function isBarredAtPress(walk: SendNowWalk, uuid: string): boolean {
  const queue = walk.atPress?.queue ?? [];
  const before = queue.slice(0, Math.max(0, queue.indexOf(uuid)));
  const barrier = before.findLastIndex((entry) => isBarrierAtPress(walk, entry));
  return before.slice(0, barrier + 1).some((entry) => isRunnableAtPress(walk, entry));
}

function onTooLate(walk: SendNowWalk, uuid: string): void {
  const isAhead = (message: string): boolean =>
    message === uuid ||
    !(walk.shown.has(message) || isSettled(walk, message) || message === walk.open?.opener);
  const canBeTaken = walk.open === undefined && (!walk.isAgyOpen || walk.unanswered.size > 0);
  const waiting = isWaiting(walk, uuid) || isRefusedSteer(walk, uuid);
  if (!waiting || walk.hooked.has(uuid) || isReachedAtPress(walk, uuid)) {
    return;
  }
  if (walk.atPress?.queue.includes(uuid) === true) {
    if (!isBarredAtPress(walk, uuid)) {
      report(walk, TOO_LATE, uuid);
    }
    return;
  }
  if (walk.sent.find(isAhead) !== uuid || canBeTaken) {
    return;
  }
  const isBarredAhead = (message: string): boolean =>
    isRefusedSteer(walk, message) && isBarrierBetween(walk, message, uuid);
  if (!walk.sent.slice(0, walk.sent.indexOf(uuid)).some(isBarredAhead)) {
    report(walk, TOO_LATE, uuid);
  }
}

/** A steer Desktop was shown whose last give `agy` refused unread: it waits in the queue again, still to run. */
function isRefusedSteer(walk: SendNowWalk, message: string): boolean {
  return (
    walk.shown.has(message) &&
    !isSettled(walk, message) &&
    !walk.read.has(message) &&
    message !== walk.open?.opener &&
    isLastGiveRefused(walk, message)
  );
}

/** Whether a change still waiting, which the moved message may not pass, was sent between `ahead` and `moved`. */
function isBarrierBetween(walk: SendNowWalk, ahead: string, moved: string): boolean {
  const from = walk.sentAt.get(ahead) ?? Number.POSITIVE_INFINITY;
  const to = walk.sentAt.get(moved) ?? Number.NEGATIVE_INFINITY;
  return [...walk.barriers.values()].some(
    (barrier: Barrier): boolean => barrier.at > from && barrier.at < to && isWaitingAt(barrier, walk.at),
  );
}

export {
  INVARIANT,
  isHalted,
  isOverAtPress,
  isStopPaid,
  type OpenTurn,
  onApplied,
  onCancel,
  onTooLate,
  onWithdrawalAnswered,
  type Pressed,
  report,
  type SendNowWalk,
  turnOf,
};
