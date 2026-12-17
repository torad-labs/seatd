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
  /** Messages `agy` read: its transcript showed it, or it finished a turn after it took it. */
  readonly read: Set<string>;
  /** Messages a later `agy` on the conversation read, from the copy the one before it kept unread. */
  readonly readLater: Set<string>;
  /** The `agy` each prompt was given to, the ones that exited on their own, and the last prompt each was stopped in. */
  readonly launchOf: Map<number, number>;
  readonly exited: Set<number>;
  /** The `agy`s that exited or were closed, and the prompts given to one after it was gone, which no `agy` took. */
  readonly gone: Set<number>;
  readonly lost: Set<number>;
  readonly stoppedUpTo: Map<number, number>;
  open: Turn | undefined;
  readonly stops: StopLedger;
  readonly found: Violation[];
}

function isAccounted(state: FlowState, message: string): boolean {
  return (
    state.prompts.has(message) ||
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
 * `agy` answered `earlier` as a newer prompt came, holding its message unread, and was then lost or stopped (the
 * translator's `session/cancel`, or `agy`'s own `cancelled`): it let go of the message, which is given again as the
 * next turn.
 */
function isLetGoUnread(state: FlowState, message: string, earlier: number): boolean {
  const launch = state.launchOf.get(earlier) ?? -1;
  const isStoppedAfter =
    (state.stoppedUpTo.get(launch) ?? -1) >= earlier ||
    [...state.endings].some(
      ([later, end]) => later >= earlier && end === "cancelled" && state.launchOf.get(later) === launch,
    );
  return !state.read.has(message) && (state.exited.has(launch) || isStoppedAfter);
}

function checkResend(state: FlowState, message: string, earlier: number): void {
  const ending = state.endings.get(earlier);
  const isUnreadSteer = !state.read.has(message) && state.turnOfPrompt.get(earlier)?.opener !== message;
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

/** Whether `message` may yet be given to `agy`: it never was, or `agy` refused, lost or let go of its last prompt. */
function isResendable(state: FlowState, message: string): boolean {
  const last = state.prompts.get(message)?.at(-1);
  return last === undefined || RESENDABLE.has(state.endings.get(last)) || isLetGoUnread(state, message, last);
}

/**
 * A prompt ended. `agy` finishing the newest prompt of a turn has read every prompt it took, those kept unread at a
 * Stop or by an `agy` before it on the conversation included, so their messages are read.
 */
function onPromptEnd(state: FlowState, event: Extract<TraceEvent, { readonly kind: "prompt_end" }>): void {
  state.endings.set(event.prompt, event.ending);
  const turn = state.turnOfPrompt.get(event.prompt);
  if (event.ending === "ended" && turn?.hasShownWork === true) {
    state.lostAfterWork.add(event.prompt);
  }
  const taken = turn?.prompts.filter((given) => state.endings.get(given.prompt) !== "refused") ?? [];
  if (event.ending !== "done" || taken.at(-1)?.prompt !== event.prompt) {
    return;
  }
  const launch = state.launchOf.get(event.prompt);
  for (const [message, prompts] of state.prompts) {
    const held = prompts.filter((given) => state.endings.get(given) !== "refused" && !state.lost.has(given));
    if (!state.read.has(message) && held.some((given) => state.launchOf.get(given) !== launch)) {
      state.readLater.add(message);
    }
    if (held.length > 0) {
      state.read.add(message);
    }
  }
}

/** `agy`'s transcript shows a read; one by an `agy` after the one given the prompt is of the copy that one kept. */
function onRead(state: FlowState, event: Extract<TraceEvent, { readonly kind: "read" }>): void {
  const turn = state.turnOfPrompt.get(event.prompt);
  const message = turn?.prompts.find((given) => given.prompt === event.prompt)?.message ?? "";
  if (!state.read.has(message) && state.launchOf.get(event.prompt) !== event.launch) {
    state.readLater.add(message);
  }
  state.read.add(message);
}

export type { FlowState };
export { checkFirstDelivery, checkResend, isAccounted, isResendable, onPromptEnd, onRead };
