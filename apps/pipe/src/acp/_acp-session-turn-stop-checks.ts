import {
  answeredIdOf,
  isOwnRead,
  type PromptEnding,
  resultOf,
  type TraceEvent,
  withdrawnOf,
} from "./_acp-model-trace.ts";
import type { Invariant, Violation } from "./_acp-session-invariants.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * What Desktop's Stop owes the turn it came in, read from a run's trace for the stop ledger
 * (`_acp-session-stop-checks.ts`). A Stop while a Desktop turn is open is that turn's, and ends it:
 * - `agy` is not given the turn's message again, as when the `agy` holding it was lost and another opens to be given it
 *   (`reviveAndResendPrompt`);
 * - the turn's result says it was stopped (stop reason `cancelled`, not an error) when `agy` was lost holding the last
 *   prompt it took (one it refused at the door it never took); when `agy` answered that prompt itself, whether it
 *   finished or stopped is its word, which the outcome rules judge. A stopped result tells Desktop the turn's messages
 *   `agy` was lost holding were stopped, steered ones it had read too; a steered one it had not read is not stopped but
 *   given to `agy` again, as the next turn (`settleSteersAtTurnEnd`), unless no read of `agy`'s was seen when it was
 *   given, which leaves it as before reads were watched: stopped;
 * - each message steered into the turn before the Stop that `agy` refused is the person's, shown inside the turn: it
 *   gets one result of its own saying it was stopped and is never given to `agy` again, wherever its refusal came,
 *   unless Desktop withdrew it and was told it was (`cancelled: true`), which is its answer. One `agy` took before in a
 *   prompt is not refused, only the prompt giving it again.
 * A turn opened by a message `agy` was given before, let go of unread and given again, has no result when `agy` lets go
 * of it unread once more: the message is handed over, and goes to `agy` again (`settleGivenBack`).
 * Send now answered `applied` while a turn is open stops that turn too, to run its message next, and one answered with
 * no turn open stops the turn of the message on its way to `agy` as it starts (the `session/cancel` that turn gets
 * first): when `agy` was lost holding the turn's last prompt, a result saying stopped tells Desktop of the messages it
 * was lost holding, as a Stop's does. A steer `agy` refused in that turn is not stopped by it, and is given again.
 */

const TURN_STOP: Invariant =
  "a Stop during a turn ends it: its message is not given to agy again, and its result says stopped if agy was lost";
const STEER_STOP: Invariant =
  "a steered message agy refused in a turn a Stop ended is answered once as stopped and never given to agy again";

interface TurnStops {
  readonly found: Violation[];
  /** The openers of the turns a Stop ended whose result has not come, with the turn's messages at the Stop. */
  readonly ended: Map<string, ReadonlySet<string>>;
  readonly members: Map<string, Set<string>>;
  /** Each turn's prompts, in the order given, with the message each carried. */
  readonly turnPrompts: Map<string, { readonly prompt: number; readonly message: string }[]>;
  readonly lastPrompt: Map<string, number>;
  readonly endings: Map<number, PromptEnding>;
  /** The messages each prompt carried, and the messages `agy`'s transcript showed it read. */
  readonly messageOf: Map<number, readonly string[]>;
  readonly read: Set<string>;
  /**
   * Messages given before any read of `agy`'s was seen, or to an `agy` that had shown none of its own (one of
   * `watched`), so none of their reads could be, each with the prompt of its latest such give: one given again once
   * reads are seen is not unwatched at its last prompt.
   */
  readonly unwatched: Map<string, number>;
  readonly watched: Set<number>;
  /** The `agy` each prompt was given to: only a read of its own prompt shows its reads can be seen. */
  readonly launchOf: Map<number, number>;
  /** Messages `agy` took in a prompt it did not refuse. */
  readonly taken: Set<string>;
  /** Steered messages `agy` refused in a turn a Stop ended, each owed a stopped answer of its own. */
  readonly owedSteers: Set<string>;
  /** Messages Desktop withdrew and was told it had (`cancelled: true`): told, so owed no stopped answer. */
  readonly withdrawn: Set<string>;
  readonly stopped: Set<string>;
  /** The ids of Desktop's Send now requests, and the openers of the turns one answered `applied` stopped. */
  readonly sendNows: Set<string>;
  readonly stoppedForNow: Set<string>;
  /** A Send now answered `applied` with no turn open, owing the next turn's start a stop, until a turn ends. */
  isNowBeforeTurn: boolean;
  /** The launches of `agy` that exited or were closed, which hear no stop. */
  readonly gone: Set<number>;
}

function createTurnStops(stopped: Set<string>): TurnStops {
  return {
    found: [],
    ended: new Map(),
    members: new Map(),
    turnPrompts: new Map(),
    lastPrompt: new Map(),
    endings: new Map(),
    messageOf: new Map(),
    read: new Set(),
    unwatched: new Map(),
    watched: new Set(),
    launchOf: new Map(),
    taken: new Set(),
    owedSteers: new Set(),
    withdrawn: new Set(),
    stopped,
    sendNows: new Set(),
    stoppedForNow: new Set(),
    isNowBeforeTurn: false,
    gone: new Set(),
  };
}

function endingOf(turns: TurnStops, prompt: number | undefined): PromptEnding | undefined {
  if (prompt === undefined) {
    return undefined;
  }
  return turns.endings.get(prompt);
}

function onPrompt(
  turns: TurnStops,
  event: Extract<TraceEvent, { readonly kind: "prompt" }>,
  opener: string | undefined,
): void {
  if (event.message === undefined) {
    return;
  }
  const turn = opener ?? event.message;
  const carried = [event.message, ...(event.joined ?? [])];
  turns.members.set(turn, new Set([...(turns.members.get(turn) ?? []), ...carried]));
  const given = { prompt: event.prompt, message: event.message };
  turns.turnPrompts.set(turn, [...(turns.turnPrompts.get(turn) ?? []), given]);
  for (const message of carried) {
    if (turns.read.size === 0 || !(turns.watched.has(event.launch) || turns.lastPrompt.has(message))) {
      turns.unwatched.set(message, event.prompt);
    }
    turns.lastPrompt.set(message, event.prompt);
  }
  turns.messageOf.set(event.prompt, carried);
  turns.launchOf.set(event.prompt, event.launch);
}

/**
 * Whether `agy` was lost holding the last prompt of `opener`'s turn: a steer it refused after that one is a prompt it
 * never took, so it leaves the turn as it was.
 */
function isLostHoldingTurn(turns: TurnStops, opener: string): boolean {
  const isRefusedSteer = (given: { readonly prompt: number; readonly message: string }): boolean =>
    given.message !== opener && endingOf(turns, given.prompt) === "refused";
  const taken = (turns.turnPrompts.get(opener) ?? []).filter((given) => !isRefusedSteer(given));
  return endingOf(turns, taken.at(-1)?.prompt) === "ended";
}

/** The result of a turn a Stop ended: what it owes its refused steers, and what it must say when `agy` was lost. */
function onResult(turns: TurnStops, event: TraceEvent, opener: string): void {
  const atStop = turns.ended.get(opener);
  if (atStop === undefined || event.kind !== "frame") {
    return;
  }
  const result = resultOf(event.line);
  if (result?.uuid !== opener) {
    return;
  }
  turns.ended.delete(opener);
  oweRefusedSteers(turns, opener, atStop);
  if (!isLostHoldingTurn(turns, opener)) {
    return;
  }
  if (result.isStopped && !result.isError) {
    tellLost(turns, opener);
    return;
  }
  turns.found.push({
    invariant: TURN_STOP,
    subject: "a turn a Stop ended, whose result does not say stopped",
    about: opener,
  });
}

/** Each message steered into `opener`'s turn before its Stop that `agy` refused is owed a stopped answer of its own. */
function oweRefusedSteers(turns: TurnStops, opener: string, atStop: ReadonlySet<string>): void {
  // One `agy` took before it still has: it refused only the prompt giving it again.
  const isRefused = (message: string): boolean =>
    endingOf(turns, turns.lastPrompt.get(message)) === "refused" && !turns.taken.has(message);
  for (const message of [...atStop].filter((member) => member !== opener && isRefused(member))) {
    turns.owedSteers.add(message);
  }
}

/**
 * `opener`'s turn ended with no result: given again, its message was let go of unread once more, and goes to `agy`
 * again (`settleSteersAtTurnEnd`). A Stop that ended it owes its refused steers their answers, and not its message.
 */
function settleGivenBack(turns: TurnStops, opener: string): void {
  const atStop = turns.ended.get(opener);
  turns.ended.delete(opener);
  if (atStop !== undefined) {
    oweRefusedSteers(turns, opener, atStop);
  }
}

/**
 * The messages of `opener`'s turn `agy` was lost holding, told stopped by a result saying so, but steered ones it was
 * seen not to have read: with no read of `agy`'s seen, every one, as before reads were watched.
 */
function tellLost(turns: TurnStops, opener: string): void {
  const isLost = (message: string): boolean =>
    endingOf(turns, turns.lastPrompt.get(message)) === "ended" &&
    (turns.read.has(message) || turns.unwatched.get(message) === turns.lastPrompt.get(message));
  for (const message of [opener, ...[...(turns.members.get(opener) ?? [])].filter(isLost)]) {
    turns.stopped.add(message);
  }
}

/** A Send now answered `applied`: it stops the open turn, or, with none open, the next one as it starts. */
function onSendNowAnswer(turns: TurnStops, line: JsonRecord, opener: string | undefined): void {
  const outcome = stringField(recordField(recordField(line, "response"), "response"), "outcome");
  if (!turns.sendNows.has(answeredIdOf(line) ?? "") || outcome !== "applied") {
    return;
  }
  if (opener === undefined) {
    turns.isNowBeforeTurn = true;
  } else {
    turns.stoppedForNow.add(opener);
  }
}

/** Send now stopping a turn, and that turn's result, which says stopped when `agy` was lost holding it. */
function noteSendNow(turns: TurnStops, event: TraceEvent, opener: string | undefined): void {
  if (event.kind === "control" && event.request.subtype === "update_queued_message") {
    turns.sendNows.add(event.id);
  }
  if (event.kind === "cancel" && opener !== undefined && turns.isNowBeforeTurn) {
    turns.isNowBeforeTurn = false;
    turns.stoppedForNow.add(opener);
  }
  if (event.kind === "exited" || event.kind === "closed") {
    turns.gone.add(event.launch);
  }
  // Given to an `agy` already gone, the turn's prompt reaches no one to hear the stop it is owed: the stop is made all
  // the same, kept for the turn, and the turn's result says so.
  if (
    event.kind === "prompt" &&
    event.message !== undefined &&
    turns.isNowBeforeTurn &&
    turns.gone.has(event.launch)
  ) {
    turns.isNowBeforeTurn = false;
    turns.stoppedForNow.add(opener ?? event.message);
  }
  if (event.kind !== "frame") {
    return;
  }
  onSendNowAnswer(turns, event.line, opener);
  const result = resultOf(event.line);
  if (opener === undefined || result?.uuid !== opener) {
    return;
  }
  turns.isNowBeforeTurn = false;
  if (!turns.stoppedForNow.delete(opener)) {
    return;
  }
  if (isLostHoldingTurn(turns, opener) && result.isStopped && !result.isError) {
    tellLost(turns, opener);
  }
}

/** Desktop told a message it withdrew was withdrawn: that is its answer. */
function noteWithdrawn(turns: TurnStops, event: TraceEvent): void {
  if (event.kind !== "frame") {
    return;
  }
  const withdrawn = withdrawnOf(event.line);
  if (withdrawn !== undefined) {
    turns.withdrawn.add(withdrawn);
  }
}

/** A prompt `agy` ended: each of its messages was taken unless `agy` refused it. */
function onPromptEnd(turns: TurnStops, event: Extract<TraceEvent, { kind: "prompt_end" }>): void {
  turns.endings.set(event.prompt, event.ending);
  for (const message of turns.messageOf.get(event.prompt) ?? []) {
    if (event.ending !== "refused") {
      turns.taken.add(message);
    }
  }
}

/** A read of a prompt: its messages are read, and a read of the launch's own prompt shows its reads can be seen. */
function onRead(turns: TurnStops, event: Extract<TraceEvent, { kind: "read" }>): void {
  if (isOwnRead(event, turns.launchOf, (prompt) => turns.messageOf.get(prompt) ?? [])) {
    turns.watched.add(event.launch);
  }
  for (const message of turns.messageOf.get(event.prompt) ?? []) {
    turns.read.add(message);
  }
}

function noteTurnStop(turns: TurnStops, event: TraceEvent, opener: string | undefined): void {
  noteSendNow(turns, event, opener);
  noteWithdrawn(turns, event);
  if (event.kind === "prompt") {
    onPrompt(turns, event, opener);
  } else if (event.kind === "prompt_end") {
    onPromptEnd(turns, event);
  } else if (event.kind === "read") {
    onRead(turns, event);
  } else if (opener !== undefined && event.kind === "control" && event.request.subtype === "interrupt") {
    turns.ended.set(opener, new Set(turns.members.get(opener)));
  } else if (opener !== undefined) {
    onResult(turns, event, opener);
  }
}

/** A prompt carrying `message`: the message of a turn a Stop ended, or a refused steer of one. */
function turnStopPromptViolations(turns: TurnStops, message: string): readonly Violation[] {
  if (turns.ended.has(message)) {
    return [
      { invariant: TURN_STOP, subject: "a message given to agy again after its turn's Stop", about: message },
    ];
  }
  if (turns.owedSteers.has(message)) {
    return [
      { invariant: STEER_STOP, subject: "a refused steer of a stopped turn, given to agy", about: message },
    ];
  }
  return [];
}

/** At the end: each refused steer of a stopped turn that never got its stopped answer. */
function turnStopEndViolations(turns: TurnStops): readonly Violation[] {
  return [...turns.owedSteers]
    .filter((message) => !(turns.stopped.has(message) || turns.withdrawn.has(message)))
    .map(
      (message): Violation => ({
        invariant: STEER_STOP,
        subject: "a refused steer of a stopped turn, never answered as stopped",
        about: message,
      }),
    );
}

export { createTurnStops, noteTurnStop, settleGivenBack, turnStopEndViolations, turnStopPromptViolations };
