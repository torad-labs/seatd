/*
 * The turn the session runs on Codex, and the id Codex named it by. Anything can wait on the turn's end, compare its
 * id and forget both; ending the turn (`endRunningTurn`) and naming it (`namedTurnIdOf`) are this module's, and only
 * codex-turn-completion.service.ts imports more than its types (dependency-cruiser `codex-turn-ends-in-one-place`).
 * The turn's end is behind a key only this module holds, so no other code can end a turn, whatever it holds of it,
 * and an id is a `NamedTurnId` only once named here, so no other code can name the running turn. A turn is a
 * `StartedTurn` only once Codex has said `turn/started` for it (`startedTurnOf`), and only a started turn can be
 * interrupted (`interruptStartedTurn`, codex-interrupt.service.ts): Codex refuses `turn/interrupt` for a turn it has
 * named but not started.
 */

/** How Codex said a turn ended. */
interface TurnOutcome {
  readonly status: string | undefined;
  /** The error Codex gave the turn itself. */
  readonly error: string | undefined;
  /** The reason Codex's `error` notice gave for the turn, which is not always why it ended. */
  readonly noticed?: string | undefined;
  /**
   * Why Codex refused to stop the turn. Codex refuses a stop only for a turn it is no longer running, so this says why
   * a turn ended only when its own end does not say it completed.
   */
  readonly stopRefused?: string | undefined;
}

const ENDS: unique symbol = Symbol("ends the running turn");
const NAMED: unique symbol = Symbol("an id Codex named the running turn by");
const STARTED: unique symbol = Symbol("a turn Codex said it started");

interface RunningTurn {
  /** Settles with the turn's outcome once it ends. */
  readonly ended: Promise<TurnOutcome>;
  [ENDS](outcome: TurnOutcome): void;
}

/** The id Codex named the running turn by, as `turn/start`'s answer gave it. */
interface NamedTurnId {
  readonly value: string;
  readonly [NAMED]: true;
}

/** The running turn, once Codex has said `turn/started` for it: from then on Codex can interrupt it. */
interface StartedTurn {
  readonly id: string;
  readonly [STARTED]: true;
}

function runningTurn(): RunningTurn {
  const { promise, resolve } = Promise.withResolvers<TurnOutcome>();
  return { ended: promise, [ENDS]: resolve };
}

function endRunningTurn(turn: RunningTurn, outcome: TurnOutcome): void {
  turn[ENDS](outcome);
}

function namedTurnIdOf(turnId: string): NamedTurnId {
  return { value: turnId, [NAMED]: true };
}

function startedTurnOf(named: NamedTurnId): StartedTurn {
  return { id: named.value, [STARTED]: true };
}

export type { NamedTurnId, RunningTurn, StartedTurn, TurnOutcome };
export { endRunningTurn, namedTurnIdOf, runningTurn, startedTurnOf };
