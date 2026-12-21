import type { PromptEnding, TraceEvent } from "./_acp-model-trace.ts";
import type { Invariant, Violation } from "./_acp-session-invariants.ts";
import type { createAgyActivity } from "./_acp-session-stop-checks.ts";

const INVARIANT: Invariant = "a Send now answered applied takes effect in the turn it was pressed in";
const TOO_LATE = "it was answered too late while it was the next message to run";

interface OpenTurn {
  readonly opener: string;
  isStopped: boolean;
  /** The prompt of the opening message `agy` refused at the door, until the turn gives it again. */
  refusedOpener: number | undefined;
  /** The prompts `agy` was given in the turn, and those it refused at the door. */
  readonly prompts: Set<number>;
  readonly refused: Set<number>;
}

interface Pressed {
  readonly uuid: string;
  /** The messages waiting as Desktop was answered, the moved one among them. */
  readonly waiting: Set<string>;
  /** The turn owed a stop, until it is stopped. */
  owedStop: OpenTurn | undefined;
  /** Pressed with no turn open: one message already on its way to `agy` may open a turn first, if it is stopped. */
  canOneGoFirst: boolean;
  /** The turn of the message that went first, until it ends. */
  first: OpenTurn | undefined;
}

/**
 * A `too_late` on the next message to run but for steers Desktop was shown and `agy` refused at the door, which wait
 * again only if a later turn gives them: its verdict waits for their next give.
 */
interface PendingTooLate {
  readonly uuid: string;
  /** The refused steers sent before it, not given again yet. */
  readonly refused: Set<string>;
  /** The turn open as Desktop was answered. */
  readonly turn: OpenTurn | undefined;
}

interface SendNowWalk {
  readonly pendingTooLate: PendingTooLate[];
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
  /** Every message's prompts in order, and the messages a read showed. */
  readonly gives: Map<string, number[]>;
  readonly read: Set<string>;
  /** Messages that will not run as sent: answered, withdrawn, or waiting when a Stop came with no turn open. */
  readonly settled: Set<string>;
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
  walk.pressed = { uuid, waiting, owedStop, canOneGoFirst: walk.open === undefined, first: undefined };
}

function isNothingTaken(turn: OpenTurn): boolean {
  return turn.prompts.size > 0 && [...turn.prompts].every((prompt) => turn.refused.has(prompt));
}

function isWaiting(walk: SendNowWalk, message: string): boolean {
  return !(walk.given.has(message) || walk.settled.has(message));
}

function isLastGiveRefused(walk: SendNowWalk, message: string): boolean {
  const last = walk.gives.get(message)?.at(-1);
  return last !== undefined && walk.endings.get(last) === "refused";
}

function onTooLate(walk: SendNowWalk, uuid: string): void {
  const isAhead = (message: string): boolean =>
    !(walk.shown.has(message) || walk.settled.has(message) || message === walk.open?.opener);
  const canBeTaken = walk.open === undefined && (!walk.isAgyOpen || walk.unanswered.size > 0);
  if (!isWaiting(walk, uuid) || walk.sent.find(isAhead) !== uuid || canBeTaken || walk.hooked.has(uuid)) {
    return;
  }
  const refused = walk.sent
    .slice(0, walk.sent.indexOf(uuid))
    .filter((message) => isRefusedSteer(walk, message));
  if (refused.length === 0) {
    report(walk, TOO_LATE, uuid);
    return;
  }
  walk.pendingTooLate.push({ uuid, refused: new Set(refused), turn: walk.open });
}

/** A steer Desktop was shown whose last give `agy` refused at the door, still to run. */
function isRefusedSteer(walk: SendNowWalk, message: string): boolean {
  return (
    walk.shown.has(message) &&
    !walk.settled.has(message) &&
    message !== walk.open?.opener &&
    isLastGiveRefused(walk, message)
  );
}

/**
 * `message` is given to `agy`, before its prompt's turn is opened, settling a pending `too_late`: a refused steer given
 * in a later turn waited ahead, so the answer was right; one given again in the turn open at the press was that turn's
 * work, not ahead. Once every one is given so, or the pressed message is given first, the answer was wrong.
 */
function onGivenAfterTooLate(walk: SendNowWalk, message: string): void {
  for (const pending of [...walk.pendingTooLate]) {
    const isSameTurn = walk.open !== undefined && walk.open === pending.turn;
    if (pending.refused.has(message) && !isSameTurn) {
      walk.pendingTooLate.splice(walk.pendingTooLate.indexOf(pending), 1);
    } else if (message === pending.uuid || pending.refused.has(message)) {
      pending.refused.delete(message);
      if (message === pending.uuid || pending.refused.size === 0) {
        walk.pendingTooLate.splice(walk.pendingTooLate.indexOf(pending), 1);
        report(walk, TOO_LATE, pending.uuid);
      }
    }
  }
}

/**
 * Whether `event` is the lost launch's reopening to give `turn`'s unread give-back: its opener was given before in
 * another turn, where that delivery was accepted, never read, its prompt in this turn ended `ended` with that launch
 * gone, and this prompt gives it again on another launch joined behind the message Send now moved.
 */
function isLostGiveBackReopening(
  walk: SendNowWalk,
  turn: OpenTurn,
  event: Extract<TraceEvent, { readonly kind: "prompt" }>,
): boolean {
  const { opener } = turn;
  if (walk.read.has(opener) || event.joined?.includes(opener) !== true) {
    return false;
  }
  const given = [...turn.prompts].filter((prompt) => walk.carried.get(prompt) === opener);
  const last = given.at(-1);
  if (last === undefined) {
    return false;
  }
  const earlier = (walk.gives.get(opener) ?? []).some(
    (prompt) => prompt < last && !turn.prompts.has(prompt) && !walk.atDoor.has(prompt),
  );
  const launch = walk.promptLaunch.get(last) ?? -1;
  return earlier && walk.endings.get(last) === "ended" && walk.gone.has(launch) && event.launch !== launch;
}

export {
  INVARIANT,
  isLostGiveBackReopening,
  isNothingTaken,
  isWaiting,
  type OpenTurn,
  onApplied,
  onGivenAfterTooLate,
  onTooLate,
  type Pressed,
  report,
  type SendNowWalk,
  TOO_LATE,
};
