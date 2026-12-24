import type { PromptEnding, TraceEvent } from "./_acp-model-trace.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import type { Turn } from "./_acp-session-outcome-checks.ts";
import type { StopLedger } from "./_acp-session-stop-checks.ts";

/*
 * The flow checker's state (`_acp-session-flow-checks.ts`), and its rules for when a message may reach `agy`, first
 * and again, and for which messages `agy` read.
 */

/** Endings after which a message may be given to `agy` again. */
const RESENDABLE: ReadonlySet<PromptEnding | undefined> = new Set(["refused", "ended"]);
/** Endings that leave a prompt with no `agy`: failed, stopped, or lost. */
const NOT_HELD: ReadonlySet<PromptEnding | undefined> = new Set(["refused", "cancelled", "ended"]);

interface FlowState {
  readonly sent: string[];
  readonly withdrawn: Set<string>;
  /** Each message's prompts, in order. */
  readonly prompts: Map<string, number[]>;
  readonly endings: Map<number, PromptEnding>;
  /** Messages Desktop was told by an error result of their own could not run, `agy` not holding them. */
  readonly reported: Set<string>;
  /** How many times `agy` had failed to start when each message was sent. */
  readonly failuresAtSend: Map<string, number>;
  startFailures: number;
  /** Counts the times `agy` could not be started, as Desktop sees it (`startFailureCounter`). */
  countStartFailures(event: TraceEvent): number;
  readonly turns: Turn[];
  readonly turnOfPrompt: Map<number, Turn>;
  /** Prompts `agy` was lost holding after their turn's work had reached Desktop. */
  readonly lostAfterWork: Set<number>;
  /**
   * Messages `agy` let go of unread, at a Stop or an exit, and not given to it since: steered ones (`noteLetGo`), and
   * those whose turn ended with no result (`closeGivenBack`).
   */
  readonly letGo: Set<string>;
  /** Messages `agy` read: its transcript showed it, or it finished a turn after it took it. */
  readonly read: Set<string>;
  /** The prompts whose read `agy`'s transcript showed, or that it held when it finished a turn. */
  readonly readPrompts: Set<number>;
  /** Messages Desktop was shown as taken in (their echo frame): one is not held for `agy`'s read (`wasPresented`). */
  readonly presented: Set<string>;
  /**
   * The `agy`s whose transcript has shown a read, and the messages first given to one before it had: with no read of
   * that `agy`'s to be seen, the translator takes such a message as `agy`'s when it is given, and gives none again
   * (`isReadWatched`, `isAgyWatched`).
   */
  readonly watched: Set<number>;
  readonly unwatched: Set<string>;
  /** The prompts whose turn ended before `agy` was given them. */
  readonly ungiven: Set<number>;
  /**
   * The `agy` each prompt was given to, the ones that exited on their own, and the last prompt each had been given as a
   * stop reached it.
   */
  readonly launchOf: Map<number, number>;
  readonly exited: Set<number>;
  /** The `agy`s that exited or were closed, and the prompts given to one after it was gone, which no `agy` took. */
  readonly gone: Set<number>;
  readonly lost: Set<number>;
  readonly stoppedUpTo: Map<number, number>;
  open: Turn | undefined;
  /** The turn the open utterance began in, whose completion belongs to it, not to the turn open at it. */
  utteranceTurn: Turn | undefined;
  readonly stops: StopLedger;
  readonly found: Violation[];
}

/** `agy` was given `message`, or the turn it opened ended with its result: one never given waits its turn still. */
function isDelivered(state: FlowState, message: string): boolean {
  const isGiven = (state.prompts.get(message) ?? []).some((prompt) => !state.ungiven.has(prompt));
  return isGiven || state.turns.some((turn) => turn.opener === message && turn.closed !== undefined);
}

function isAccounted(state: FlowState, message: string): boolean {
  return (
    isDelivered(state, message) ||
    state.withdrawn.has(message) ||
    state.reported.has(message) ||
    state.stops.stopped.has(message)
  );
}

function checkFirstDelivery(state: FlowState, message: string): void {
  const before = state.sent.slice(0, state.sent.indexOf(message));
  if (before.some((earlier) => !isAccounted(state, earlier))) {
    state.found.push({
      invariant: "messages first reach agy in the order Desktop sent them",
      subject: "a message overtook one sent before it",
      about: message,
    });
  }
}

/**
 * `agy` was lost or stopped holding `earlier` (by the translator, or by its own `cancelled`): it let go of what it had
 * not read.
 */
function isDropped(state: FlowState, earlier: number): boolean {
  const launch = state.launchOf.get(earlier) ?? -1;
  const isStoppedAfter =
    (state.stoppedUpTo.get(launch) ?? -1) >= earlier ||
    [...state.endings].some(
      ([later, end]) => later >= earlier && end === "cancelled" && state.launchOf.get(later) === launch,
    );
  return state.exited.has(launch) || isStoppedAfter;
}

/**
 * `agy` let go of `message` unread in `earlier`, its last prompt, or that prompt's turn ended, failed, with it unread:
 * it is given again as the next turn. Only that prompt's read, or `agy` finishing with it, takes a message given again.
 */
function isLetGoUnread(state: FlowState, message: string, earlier: number): boolean {
  const isGivenBefore = (state.prompts.get(message) ?? []).some((given) => given < earlier);
  // Given before, only this prompt's read takes it; given once, any read of it does.
  const isRead =
    (isGivenBefore && state.readPrompts.has(earlier)) || (!isGivenBefore && state.read.has(message));
  const isTurnOver = state.turnOfPrompt.get(earlier)?.closed !== undefined;
  return !isRead && (isDropped(state, earlier) || isTurnOver);
}

/**
 * Notes each steered message whose last prompt `agy` let go of unread, once `agy` holds no prompt open: the message is
 * owed to `agy` again. One of a turn `agy` finished, Stop or not, was read.
 */
function noteLetGo(state: FlowState): void {
  if (![...state.launchOf.keys()].every((prompt) => state.endings.has(prompt))) {
    return;
  }
  for (const [message, prompts] of state.prompts) {
    const last = prompts.at(-1) ?? -1;
    // One whose prompt `agy` refused goes back as a refused steer does (`retireSteer`), by rules of its own.
    const isTaken = state.endings.get(last) !== "refused";
    const isSteer = state.turnOfPrompt.get(last)?.opener !== message;
    // One `agy` was never given is owed to it, shown as it was sent or not.
    const isHeldForRead = !state.unwatched.has(message) || state.ungiven.has(last);
    if (isTaken && isSteer && isHeldForRead && !state.read.has(message) && isDropped(state, last)) {
      state.letGo.add(message);
    }
  }
  closeGivenBack(state);
}

/**
 * Whether the turn's last prompt was let go: `agy` lost the prompt (`ended`), was stopped (`cancelled`), was lost
 * under a Stop (`isStoppedHere`), or answered it (`done`) in a later give of the message, which settles a stale
 * given-back turn. A refusal keeps the turn open for its own refusal result, unless a Stop was marked for the turn
 * (`promptStop`, recorded by the interrupt that reaches `agy`) or the refusing `agy` has since gone.
 */
function isLetGoEnding(
  state: FlowState,
  open: Turn | undefined,
  last: number | undefined,
  lastEnding: PromptEnding | undefined,
): boolean {
  const launch = state.launchOf.get(last ?? -1) ?? -1;
  const isStoppedHere = (state.stoppedUpTo.get(launch) ?? -1) >= (last ?? -1);
  if (lastEnding === "ended" || lastEnding === "cancelled" || lastEnding === "done" || isStoppedHere) {
    return true;
  }
  if (lastEnding !== "refused" || !state.gone.has(launch)) {
    return false;
  }
  // An `agy` that refused and then went may still have written that refusal before going: delivered at its exit with
  // no later steer, it owes the turn its error result, so the turn stays open. Only a later active steer lost on that
  // exit settles the turn here, as its loss is the let-go.
  return (
    open?.prompts.some(
      ({ prompt }) =>
        prompt > (last ?? -1) &&
        state.endings.get(prompt) === "ended" &&
        state.gone.has(state.launchOf.get(prompt) ?? -1),
    ) === true
  );
}

/**
 * The open turn's message was given again after `agy` let go of it unread, and `agy` let go of it unread once more: it
 * goes back to the queue, still handed over and owed to `agy`, and the turn ends with no result
 * (`settleSteersAtTurnEnd`). Only a let-go ending takes this route (`isLetGoEnding`); an opening prompt `agy` refused
 * is an answer that settles the turn with its refusal's result, so the turn stays open for it. A message Desktop was
 * already shown as taken in (its echo frame, `showUnlessReadWatched`, `wasPresented`) is not held for `agy`'s read, so
 * its turn ends with its result as any turn does.
 */
function closeGivenBack(state: FlowState): void {
  const { open } = state;
  const prompts = state.prompts.get(open?.opener ?? "") ?? [];
  const last = prompts.at(-1);
  const isLetGo = isLetGoEnding(state, open, last, state.endings.get(last ?? -1));
  const isGivenAgain = prompts.some(
    (given) => state.turnOfPrompt.get(given) !== open && state.endings.get(given) !== "refused",
  );
  const isUnread = open !== undefined && !state.read.has(open.opener) && !state.presented.has(open.opener);
  if (
    open !== undefined &&
    last !== undefined &&
    isLetGo &&
    isGivenAgain &&
    isUnread &&
    isDropped(state, last)
  ) {
    state.open = undefined;
    state.letGo.add(open.opener);
    state.stops.givenBack(open.opener);
  }
}

function checkResend(state: FlowState, message: string, earlier: number): void {
  const ending = state.endings.get(earlier);
  // Steered into the turn and unread, or given again as its turn after `agy` let go of it and that prompt unread (a
  // copy `agy` kept, read, is not acted on): the turn's work was not its.
  const isGivenAgain = (state.prompts.get(message) ?? []).some(
    (given) => given < earlier && state.endings.get(given) !== "refused",
  );
  const isUnreadSteer =
    (!state.read.has(message) && state.turnOfPrompt.get(earlier)?.opener !== message) ||
    (isGivenAgain && !state.readPrompts.has(earlier));
  if (state.lostAfterWork.has(earlier) && !isUnreadSteer) {
    state.found.push({
      invariant:
        "a message agy was lost holding is given again only if none of its turn's work reached Desktop",
      subject: "a message given to agy again after Desktop was shown its turn's work",
      about: message,
    });
  }
  if (!(RESENDABLE.has(ending) || isLetGoUnread(state, message, earlier))) {
    let subject = "while agy still held its earlier prompt";
    if (ending !== undefined) {
      subject = "after agy took its earlier prompt";
    }
    state.found.push({
      invariant:
        "a message reaches agy again only after agy refused or lost it, or was stopped before reading it",
      subject,
      about: message,
    });
  }
}

/**
 * Whether a read of `prompt` is `launch`'s own: a prompt it finished or one it still holds is, while no later prompt on
 * that launch belongs to another turn; one it let go unread is its own only while no prompt it took came after.
 */
function isLatestOnLaunch(state: FlowState, prompt: number, launch: number): boolean {
  if (state.launchOf.get(prompt) !== launch) {
    return false;
  }
  const turn = state.turnOfPrompt.get(prompt);
  const later = [...state.launchOf].filter(
    ([other, otherLaunch]) => otherLaunch === launch && other > prompt,
  );
  if (later.some(([other]) => state.turnOfPrompt.get(other) !== turn)) {
    return false;
  }
  const ending = state.endings.get(prompt);
  if (ending !== "cancelled" && ending !== "ended") {
    return true;
  }
  return later.length === 0;
}

/** Whether `message` may yet be given to `agy`: it never was, or `agy` refused, lost or let go of its last prompt. */
function isResendable(state: FlowState, message: string): boolean {
  const last = state.prompts.get(message)?.at(-1);
  return last === undefined || RESENDABLE.has(state.endings.get(last)) || isLetGoUnread(state, message, last);
}

/**
 * The turn of `prompt` ended before `agy` was given it. A message of it sent behind an open tool was not shown as it was
 * sent: its read is waited for from its next give on.
 */
function noteUngiven(state: FlowState, prompt: number): void {
  state.ungiven.add(prompt);
  for (const given of state.turnOfPrompt.get(prompt)?.prompts ?? []) {
    if (given.prompt === prompt && !state.presented.has(given.message)) {
      state.unwatched.delete(given.message);
    }
  }
}

/**
 * A prompt ended. `agy` finishing a turn has read every prompt it still held, so their messages are read. One whose turn
 * ended before `agy` was given it is owed to `agy`, though it was shown as it was sent.
 */
function onPromptEnd(state: FlowState, event: Extract<TraceEvent, { readonly kind: "prompt_end" }>): void {
  state.endings.set(event.prompt, event.ending);
  const turn = state.turnOfPrompt.get(event.prompt);
  if (event.ending === "ended" && turn?.hasShownWork === true && event.isUngiven !== true) {
    state.lostAfterWork.add(event.prompt);
  }
  if (event.isUngiven === true) {
    noteUngiven(state, event.prompt);
  }
  const taken = turn?.prompts.filter((given) => state.endings.get(given.prompt) !== "refused") ?? [];
  if (event.ending !== "done" || taken.at(-1)?.prompt !== event.prompt) {
    return;
  }
  for (const [message, prompts] of state.prompts) {
    const held = prompts.filter(
      (given) =>
        state.launchOf.get(given) === state.launchOf.get(event.prompt) &&
        !(NOT_HELD.has(state.endings.get(given)) || state.lost.has(given) || state.ungiven.has(given)),
    );
    if (held.length > 0) {
      state.read.add(message);
    }
    for (const given of held) {
      state.readPrompts.add(given);
    }
  }
}

/** `agy`'s transcript shows a read, of every message its prompt gave. */
function onRead(state: FlowState, event: Extract<TraceEvent, { readonly kind: "read" }>): void {
  state.watched.add(event.launch);
  state.readPrompts.add(event.prompt);
  const turn = state.turnOfPrompt.get(event.prompt);
  const isOwn = isLatestOnLaunch(state, event.prompt, event.launch);
  for (const { message } of turn?.prompts.filter((given) => given.prompt === event.prompt) ?? []) {
    state.read.add(message);
    // A read of a prompt by the `agy` that held it is evidence that message was taken account of, however late the
    // read reaches the transcript, so any give-back owed for it ends: the next turn answering it answers both. A read
    // of a copy an `agy` kept from before is none (`agy` reads its own history, not the message), so it does not end;
    // once another prompt was given to that `agy`, a read of the earlier prompt's text is of that copy, not own work.
    if (isOwn) {
      state.letGo.delete(message);
    }
  }
}

export type { FlowState };
export { checkFirstDelivery, checkResend, isAccounted, isResendable, noteLetGo, onPromptEnd, onRead };
