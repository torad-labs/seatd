import type { TraceEvent } from "./_acp-model-trace.ts";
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
  /** The prompt of the opening message, once `agy` failed it, until the turn gives it again. */
  refusedOpener: number | undefined;
  /** The prompts `agy` was given in the turn. */
  readonly prompts: Set<number>;
}

interface Pressed {
  readonly uuid: string;
  /** The messages waiting as Desktop was answered, the moved one among them. */
  readonly waiting: Set<string>;
  /** Only requests bound to earlier settings may keep their position. */
  readonly beforeSettings: Set<string>;
  /** Steers still in flight at the press and returned unread after it. */
  readonly inFlight: Set<number>;
  readonly returned: Set<string>;
  /** The turn owed a stop, until it is stopped. */
  owedStop: OpenTurn | undefined;
  /** Whether a stop of that turn leaves no sign but that the turn goes no further (`isReopening`). */
  isStopUnseen: boolean;
  /** The runner had taken another message for `agy`, which may open a turn first, if that turn is stopped. */
  taken: string | undefined;
  /** An opener ahead of the change to which the taken message can yield. */
  earlierTurn: OpenTurn | undefined;
  /** The turn of the message that went first, until it ends. */
  first: OpenTurn | undefined;
}

interface SendNowWalk {
  /** The trace event being walked, counted from one. */
  at: number;
  /** Each change a message sent now may not pass (`BARRIERS`). */
  readonly barriers: Map<string, Barrier>;
  /** The last prompt that carried each message, over the whole run. */
  readonly lastPromptOf: ReadonlyMap<string, number>;
  readonly sent: string[];
  readonly read: Set<number>;
  readonly given: Set<string>;
  /** The first message each prompt carried. */
  readonly carried: Map<number, string>;
  /** The messages each prompt carried, first and joined. */
  readonly promptMessages: Map<number, readonly string[]>;
  /** The launch each prompt was given to, and the launches that exited or were closed. */
  readonly promptLaunch: Map<number, number>;
  readonly gone: Set<number>;
  /** The prompts that carried each message, first or joined, in order. */
  readonly gives: Map<string, number[]>;
  /** The prompts whose turn ended before `agy` was given them. */
  readonly ungiven: Set<number>;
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
    beforeSettings: beforeSettings(walk, uuid),
    inFlight: new Set(walk.open?.prompts),
    returned: new Set(),
    owedStop,
    isStopUnseen: owedStop !== undefined && isReopening(walk, owedStop),
    taken: walk.atPress?.taken,
    earlierTurn: undefined,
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
    (prompt) => !(turn.prompts.has(prompt) || walk.ungiven.has(prompt)),
  );
  return isLost && isGivenBefore;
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
  return { opener: message, isStopped: false, refusedOpener: undefined, prompts: new Set() };
}

/** Whether `message` will not run as sent, or may not, its withdrawal still to be answered. */
function isSettled(walk: SendNowWalk, message: string): boolean {
  return walk.settled.has(message) || [...walk.withdrawing.values()].includes(message);
}

/**
 * The message a withdrawal answered `cancelled: true` took back, which will not run. One refused takes nothing back: the
 * message still runs.
 */
function onWithdrawalAnswered(walk: SendNowWalk, id: string, isWithdrawn: boolean): string | undefined {
  const uuid = walk.withdrawing.get(id);
  walk.withdrawing.delete(id);
  if (uuid === undefined || !isWithdrawn) {
    return undefined;
  }
  walk.settled.add(uuid);
  return uuid;
}

/** What a Send now may not pass: a change still queued, or a message a Stop reached, whose result comes first. */
function isBarrierAtPress(walk: SendNowWalk, entry: PressEntry): boolean {
  if (typeof entry === "string") {
    return walk.atPress?.stopped.includes(entry) === true;
  }
  const barrier = walk.barriers.get(entry.control);
  return barrier !== undefined && isWaitingAt(barrier, walk.at);
}

/**
 * Whether `entry` of the queue is a message that still runs: no Stop and no withdrawal reached it as Desktop pressed.
 */
function isRunnableAtPress(walk: SendNowWalk, entry: PressEntry): boolean {
  return typeof entry === "string" && !isSettled(walk, entry) && !isReachedAtPress(walk, entry);
}

function isReachedAtPress({ atPress }: SendNowWalk, message: string): boolean {
  return atPress?.stopped.includes(message) === true || atPress?.withdrawn.includes(message) === true;
}

/** A message that will run waits before something the press may not pass. */
function beforeSettings(walk: SendNowWalk, uuid: string): Set<string> {
  const queue = walk.atPress?.queue ?? [];
  const before = queue.slice(0, Math.max(0, queue.indexOf(uuid)));
  const barrier = before.findLastIndex((entry) => isBarrierAtPress(walk, entry));
  const messages = new Set<string>();
  for (const queued of before.slice(0, Math.max(0, barrier))) {
    if (typeof queued === "string" && isRunnableAtPress(walk, queued)) {
      messages.add(queued);
    }
  }
  return messages;
}

/**
 * The runner can put its taken message back behind a promoted opener
 * (yieldToWaitingNow). If that opener precedes the settings barrier, the
 * taken message can reach agy as a steer in that same earlier turn. It did
 * not open a turn of its own. No other waiting message inherits its place.
 */
function precedesChange(pressed: Pressed, open: OpenTurn | undefined, message: string): boolean {
  if (!open) {
    return false;
  }
  if (pressed.beforeSettings.delete(message)) {
    if (open.opener === message) {
      pressed.earlierTurn = open;
    }
    return true;
  }
  if (
    message === pressed.taken &&
    message !== pressed.uuid &&
    pressed.earlierTurn === open &&
    open.opener !== message
  ) {
    pressed.taken = undefined;
    return true;
  }
  return false;
}

function onTooLate(walk: SendNowWalk, uuid: string): void {
  const isAhead = (message: string): boolean =>
    message === uuid ||
    !(walk.shown.has(message) || isSettled(walk, message) || message === walk.open?.opener);
  if (isSettled(walk, uuid) || walk.hooked.has(uuid) || isReachedAtPress(walk, uuid)) {
    return;
  }
  if (walk.atPress?.queue.includes(uuid) === true) {
    report(walk, TOO_LATE, uuid);
    return;
  }
  const canBeTaken = walk.open === undefined && (!walk.isAgyOpen || walk.unanswered.size > 0);
  if (!walk.given.has(uuid) && walk.sent.find(isAhead) === uuid && !canBeTaken) {
    report(walk, TOO_LATE, uuid);
  }
}

/** A steer given before the press can return after it. Only an ordinary runnable message
 * still waiting under the old settings can put that steer ahead of the change. */
function noteReturned(walk: SendNowWalk, event: Extract<TraceEvent, { readonly kind: "prompt_end" }>): void {
  const { pressed, open } = walk;
  const message = walk.carried.get(event.prompt);
  if (
    pressed?.inFlight.delete(event.prompt) !== true ||
    message === undefined ||
    message === open?.opener ||
    message === pressed.uuid
  ) {
    return;
  }
  if (event.ending === "done" || walk.read.has(event.prompt) || isSettled(walk, message)) {
    return;
  }
  // A previous attempt can have echoed this message even though this prompt never reached the agent.
  if (event.ending === "cancelled" && event.isUngiven !== true && walk.shown.has(message)) {
    return;
  }
  pressed.returned.add(message);
}

function returnedBeforeSettings(walk: SendNowWalk, message: string): boolean {
  const { pressed } = walk;
  if (pressed?.returned.delete(message) !== true || isSettled(walk, message)) {
    return false;
  }
  return [...pressed.beforeSettings].some(
    (waiting) =>
      walk.atPress?.promoted?.includes(waiting) !== true &&
      isRunnableAtPress(walk, waiting) &&
      walk.sent.indexOf(waiting) > walk.sent.indexOf(message),
  );
}

export {
  INVARIANT,
  isOverAtPress,
  noteReturned,
  type OpenTurn,
  onApplied,
  onTooLate,
  onWithdrawalAnswered,
  type Pressed,
  precedesChange,
  report,
  returnedBeforeSettings,
  type SendNowWalk,
  turnOf,
};
