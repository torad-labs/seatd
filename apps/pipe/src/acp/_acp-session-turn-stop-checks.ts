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
 * What Desktop's Stop owes the turn it came in (`_acp-session-stop-checks.ts`). A Stop while a turn is open is that
 * turn's: `agy` is not given the turn's message again, and its result says stopped (`cancelled`) when `agy` was lost. A
 * stopped result tells Desktop of the lost messages, read ones too; an unread steered one is not stopped but given again
 * as the next turn, unless Desktop was shown it taken in at the handover. A refused steer is owed one stopped answer of
 * its own, unless Desktop withdrew it and was told it was (`cancelled: true`). Send now `applied` with a turn open stops
 * that turn; with none it stops the turn of the message on its way to `agy` as it starts: a stopped result tells Desktop
 * of the lost ones, as a Stop's.
 */

const TURN_STOP: Invariant =
  "a Stop during a turn ends it: its message is not given to agy again, and its result says stopped if agy was lost";
const STEER_STOP: Invariant =
  "a steered message agy refused in a turn a Stop ended is answered once as stopped and never given to agy again";

interface TurnStops {
  readonly found: Violation[];
  readonly ended: Map<string, ReadonlySet<string>>;
  readonly members: Map<string, Set<string>>;
  readonly turnPrompts: Map<string, { readonly prompt: number; readonly message: string }[]>;
  readonly lastPrompt: Map<string, number>;
  readonly endings: Map<number, PromptEnding>;
  readonly messageOf: Map<number, readonly string[]>;
  readonly read: Set<string>;
  /** Messages given before any read of `agy`'s was seen, each with the prompt of its latest such give. */
  readonly unwatched: Map<string, number>;
  readonly watched: Set<number>;
  readonly launchOf: Map<number, number>;
  readonly taken: Set<string>;
  readonly owedSteers: Set<string>;
  readonly withdrawn: Set<string>;
  readonly stopped: Set<string>;
  readonly sendNows: Set<string>;
  readonly stoppedForNow: Set<string>;
  isNowBeforeTurn: boolean;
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

function isLostHoldingTurn(turns: TurnStops, opener: string): boolean {
  const isRefusedSteer = (given: { readonly prompt: number; readonly message: string }): boolean =>
    given.message !== opener && endingOf(turns, given.prompt) === "refused";
  const taken = (turns.turnPrompts.get(opener) ?? []).filter((given) => !isRefusedSteer(given));
  return endingOf(turns, taken.at(-1)?.prompt) === "ended";
}

/** The result of a turn a Stop ended: what it owes its refused steers, and what it must say when `agy` was lost. */
function onResult(
  turns: TurnStops,
  event: TraceEvent,
  opener: string,
  isPresented: (message: string) => boolean,
): void {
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
    tellLost(turns, opener, isPresented);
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
  const isRefused = (message: string): boolean =>
    endingOf(turns, turns.lastPrompt.get(message)) === "refused" && !turns.taken.has(message);
  for (const message of [...atStop].filter((member) => member !== opener && isRefused(member))) {
    turns.owedSteers.add(message);
  }
}

function settleGivenBack(turns: TurnStops, opener: string): void {
  const atStop = turns.ended.get(opener);
  turns.ended.delete(opener);
  if (atStop !== undefined) {
    oweRefusedSteers(turns, opener, atStop);
  }
}

function tellLost(turns: TurnStops, opener: string, isPresented: (message: string) => boolean): void {
  const isKept = (message: string): boolean =>
    endingOf(turns, turns.lastPrompt.get(message)) === "ended" &&
    (turns.read.has(message) ||
      (turns.unwatched.get(message) === turns.lastPrompt.get(message) && isPresented(message)));
  for (const message of [opener, ...[...(turns.members.get(opener) ?? [])].filter(isKept)]) {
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
function noteSendNow(
  turns: TurnStops,
  event: TraceEvent,
  opener: string | undefined,
  isPresented: (message: string) => boolean,
): void {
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
  // Given to an `agy` already gone, the turn's prompt hears nothing: the stop is kept for the turn, and its result says so.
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
    tellLost(turns, opener, isPresented);
  }
}

function noteWithdrawn(turns: TurnStops, event: TraceEvent): void {
  if (event.kind !== "frame") {
    return;
  }
  const withdrawn = withdrawnOf(event.line);
  if (withdrawn !== undefined) {
    turns.withdrawn.add(withdrawn);
  }
}

/** Each prompt `agy` answered: its messages were taken unless `agy` refused it. */
function onPromptEnd(turns: TurnStops, event: Extract<TraceEvent, { kind: "prompt_end" }>): void {
  turns.endings.set(event.prompt, event.ending);
  for (const message of turns.messageOf.get(event.prompt) ?? []) {
    if (event.ending !== "refused") {
      turns.taken.add(message);
    }
  }
}

/** A read of a prompt: its messages are read, and its own read shows the launch's reads can be seen. */
function onRead(turns: TurnStops, event: Extract<TraceEvent, { kind: "read" }>): void {
  if (isOwnRead(event, turns.launchOf, (prompt) => turns.messageOf.get(prompt) ?? [])) {
    turns.watched.add(event.launch);
  }
  for (const message of turns.messageOf.get(event.prompt) ?? []) {
    turns.read.add(message);
  }
}

function noteTurnStop(
  turns: TurnStops,
  event: TraceEvent,
  opener: string | undefined,
  isPresented: (message: string) => boolean,
): void {
  noteSendNow(turns, event, opener, isPresented);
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
    onResult(turns, event, opener, isPresented);
  }
}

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
