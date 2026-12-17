import type { CodexLineState } from "./codex.types.ts";
import {
  endRunningTurn,
  namedTurnIdOf,
  type RunningTurn,
  runningTurn,
  type TurnOutcome,
} from "./codex-running-turn.policy.ts";

/*
 * The one place a Codex turn is named and ended. A turn is named by `turn/start`'s answer, and ends on the completion
 * that names it, on the loss of its Codex, or never. Before `turn/start` is answered the session does not know its
 * turn's id: a completion that comes then is kept by the id it names, and ends the turn only if `turn/start` then names
 * that id; any other is dropped. A completion naming no turn, or another turn, ends nothing. Codex's `error` notice for
 * a turn is kept with that turn's outcome; whether it is why the turn ended is `codex-turn-outcomes.policy.ts`'s to say.
 */

function reportsOf(state: CodexLineState): NonNullable<CodexLineState["turnReports"]> {
  state.turnReports ??= { early: new Map(), errors: new Map() };
  return state.turnReports;
}

function endActiveTurn(state: CodexLineState, outcome: TurnOutcome): void {
  if (state.activeTurnDone !== undefined) {
    endRunningTurn(state.activeTurnDone, outcome);
  }
  state.activeTurnDone = undefined;
  state.activeTurnId = undefined;
  state.isInterruptAsked = false;
}

function withNoticedReason(state: CodexLineState, turnId: string, outcome: TurnOutcome): TurnOutcome {
  return { ...outcome, noticed: reportsOf(state).errors.get(turnId) };
}

/** A turn is about to be started: it is the running turn, and nothing Codex said of earlier turns carries over to it. */
function beginTurn(state: CodexLineState): RunningTurn {
  const turn = runningTurn();
  state.activeTurnDone = turn;
  state.turnReports = { early: new Map(), errors: new Map() };
  return turn;
}

/** Codex's `error` notice for `turnId`, after which it will not retry: kept with that turn's outcome. */
function noteTurnError(state: CodexLineState, turnId: string, message: string): void {
  reportsOf(state).errors.set(turnId, message);
}

/** A completion Codex sent for the turn it names `turnId`. */
function completeNamedTurn(state: CodexLineState, turnId: string, outcome: TurnOutcome): void {
  if (state.activeTurnDone === undefined) {
    return;
  }
  if (state.activeTurnId === undefined) {
    reportsOf(state).early.set(turnId, outcome);
    return;
  }
  if (turnId === state.activeTurnId.value) {
    endActiveTurn(state, withNoticedReason(state, turnId, outcome));
  }
}

/**
 * `turn/start` was answered naming `turnId`: the running turn is that one, and a completion Codex sent for it first
 * ends it now. An answer naming no turn leaves a turn no completion could ever end, so it ends at once as failed.
 */
function nameStartedTurn(state: CodexLineState, turnId: string | undefined): void {
  const { early } = reportsOf(state);
  const completed = early.get(turnId ?? "");
  early.clear();
  if (turnId === undefined) {
    endActiveTurn(state, { status: "failed", error: "codex started the turn without naming it" });
    return;
  }
  state.activeTurnId = namedTurnIdOf(turnId);
  if (completed !== undefined) {
    endActiveTurn(state, withNoticedReason(state, turnId, completed));
  }
}

/** The running turn's Codex is gone: the turn ends as failed with `reason`. */
function endTurnAsLost(state: CodexLineState, reason: string): void {
  endActiveTurn(state, { status: "failed", error: reason });
}

export { beginTurn, completeNamedTurn, endTurnAsLost, nameStartedTurn, noteTurnError };
