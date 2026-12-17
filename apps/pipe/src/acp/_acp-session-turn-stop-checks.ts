import { type PromptEnding, resultOf, type TraceEvent } from "./_acp-model-trace.ts";
import type { Invariant, Violation } from "./_acp-session-invariants.ts";

/*
 * What Desktop's Stop owes the turn it came in, read from a run's trace for the stop ledger
 * (`_acp-session-stop-checks.ts`). A Stop while a Desktop turn is open is that turn's, and ends it:
 * - `agy` is not given the turn's message again, as when the `agy` holding it was lost and another opens to be given it
 *   (`reviveAndResendPrompt`);
 * - the turn's result says it was stopped (stop reason `cancelled`, not an error) when `agy` was lost holding its last
 *   prompt; when `agy` answered that prompt itself, whether it finished or stopped is its word, which the outcome rules
 *   judge. A stopped result tells Desktop the turn's messages `agy` was lost holding were stopped, steered ones too;
 * - each message steered into the turn before the Stop that `agy` refused is the person's, shown inside the turn: it
 *   gets one result of its own saying it was stopped and is never given to `agy` again, wherever its refusal came.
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
  readonly lastOfTurn: Map<string, number>;
  readonly lastPrompt: Map<string, number>;
  readonly endings: Map<number, PromptEnding>;
  /** Steered messages `agy` refused in a turn a Stop ended, each owed a stopped answer of its own. */
  readonly owedSteers: Set<string>;
  readonly stopped: Set<string>;
}

function createTurnStops(stopped: Set<string>): TurnStops {
  return {
    found: [],
    ended: new Map(),
    members: new Map(),
    lastOfTurn: new Map(),
    lastPrompt: new Map(),
    endings: new Map(),
    owedSteers: new Set(),
    stopped,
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
  turns.members.set(turn, new Set([...(turns.members.get(turn) ?? []), event.message]));
  turns.lastOfTurn.set(turn, event.prompt);
  turns.lastPrompt.set(event.message, event.prompt);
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
  const isRefused = (message: string): boolean =>
    endingOf(turns, turns.lastPrompt.get(message)) === "refused";
  for (const message of [...atStop].filter((member) => member !== opener && isRefused(member))) {
    turns.owedSteers.add(message);
  }
  if (endingOf(turns, turns.lastOfTurn.get(opener)) !== "ended") {
    return;
  }
  if (result.isStopped && !result.isError) {
    const isLost = (message: string): boolean => endingOf(turns, turns.lastPrompt.get(message)) === "ended";
    for (const message of [opener, ...[...(turns.members.get(opener) ?? [])].filter(isLost)]) {
      turns.stopped.add(message);
    }
    return;
  }
  turns.found.push({
    invariant: TURN_STOP,
    subject: "a turn a Stop ended, whose result does not say stopped",
    about: opener,
  });
}

function noteTurnStop(turns: TurnStops, event: TraceEvent, opener: string | undefined): void {
  if (event.kind === "prompt") {
    onPrompt(turns, event, opener);
  } else if (event.kind === "prompt_end") {
    turns.endings.set(event.prompt, event.ending);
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
    .filter((message) => !turns.stopped.has(message))
    .map(
      (message): Violation => ({
        invariant: STEER_STOP,
        subject: "a refused steer of a stopped turn, never answered as stopped",
        about: message,
      }),
    );
}

export { createTurnStops, noteTurnStop, turnStopEndViolations, turnStopPromptViolations };
