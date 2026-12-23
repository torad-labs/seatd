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
  /** The prompt of the opening message, once `agy` failed it, until the turn gives it again. */
  refusedOpener: number | undefined;
  /** The prompts `agy` was given in the turn. */
  readonly prompts: Set<number>;
}

interface Pressed {
  readonly uuid: string;
  /** The messages waiting as Desktop was answered, the moved one among them. */
  readonly waiting: Set<string>;
  /** The turn owed a stop, until it is stopped. */
  owedStop: OpenTurn | undefined;
  /** How many prompts that turn had given an `agy` already lost at the press. With no more given, nothing ran on. */
  readonly lostPrompts: number | undefined;
  /** Pressed with no turn open: one message already on its way to `agy` may open a turn first, if it is stopped. */
  canOneGoFirst: boolean;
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
  readonly given: Set<string>;
  /** The message each prompt carried. */
  readonly carried: Map<number, string>;
  /** The launch each prompt was given to, the messages it carried, and how it ended. */
  readonly promptLaunch: Map<number, number>;
  readonly promptMessages: Map<number, readonly string[]>;
  readonly endings: Map<number, PromptEnding>;
  readonly gone: Set<number>;
  /** Every message's prompts in order, and the messages a read showed. */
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
  let lostPrompts: number | undefined;
  if (walk.open !== undefined && !walk.open.isStopped) {
    owedStop = walk.open;
    const last = Math.max(...owedStop.prompts);
    if (walk.gone.has(walk.promptLaunch.get(last) ?? -1)) {
      lostPrompts = owedStop.prompts.size;
    }
  }
  walk.pressed = {
    uuid,
    waiting,
    owedStop,
    lostPrompts,
    canOneGoFirst: walk.open === undefined,
    first: undefined,
  };
}

/** Whether `message` will not run as sent, or may not, its withdrawal still to be answered. */
function isSettled(walk: SendNowWalk, message: string): boolean {
  return walk.settled.has(message) || [...walk.withdrawing.values()].includes(message);
}

/**
 * A withdrawal answered `cancelled: true` settles its message. One refused takes nothing back: the message still
 * runs.
 */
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
  if (!isWaiting(walk, uuid) || walk.hooked.has(uuid) || isReachedAtPress(walk, uuid)) {
    return;
  }
  if (walk.atPress?.queue.includes(uuid) === true) {
    if (!isBarredAtPress(walk, uuid) && (walk.atPress.taken !== undefined || !canBeTaken)) {
      report(walk, TOO_LATE, uuid);
    }
    return;
  }
  if (walk.sent.find(isAhead) === uuid && !canBeTaken) {
    report(walk, TOO_LATE, uuid);
  }
}

/**
 * Whether `event` is the lost launch's reopening to give `turn`'s unread give-back: its opener was given before in
 * another turn, accepted but never read. This launch lost the opener, and the next launch gets that unread work
 * joined behind the message Send now moved.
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
  const earlier = (walk.gives.get(opener) ?? []).some((prompt) => prompt < last && !turn.prompts.has(prompt));
  const launch = walk.promptLaunch.get(last) ?? -1;
  if (!(earlier && walk.gone.has(launch)) || event.launch === launch) {
    return false;
  }
  return walk.endings.get(last) === "ended";
}

export {
  INVARIANT,
  isLostGiveBackReopening,
  type OpenTurn,
  onApplied,
  onTooLate,
  onWithdrawalAnswered,
  type Pressed,
  report,
  type SendNowWalk,
};
