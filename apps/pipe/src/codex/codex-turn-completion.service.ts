import type { CodexState, TurnOutcome } from "./codex.types.ts";

/*
 * The one place a Codex turn is named and ended. A turn is named by `turn/start`'s answer, and ends on the completion
 * that names it, on the loss of its Codex, or never. Before `turn/start` is answered the session does not know its
 * turn's id: a completion that comes then is kept by the id it names, and ends the turn only if `turn/start` then names
 * that id; any other is dropped. A completion naming no turn, or another turn, ends nothing. Codex's `error` notice for
 * a turn is kept as that turn's reason, for a failure that gives none of its own.
 */

function reportsOf(state: CodexState): NonNullable<CodexState["turnReports"]> {
  state.turnReports ??= { early: new Map(), errors: new Map() };
  return state.turnReports;
}

function endActiveTurn(state: CodexState, outcome: TurnOutcome): void {
  state.activeTurnDone?.resolve(outcome);
  state.activeTurnDone = undefined;
  state.activeTurnId = undefined;
  state.isInterruptAsked = false;
}

function withNoticedReason(state: CodexState, turnId: string, outcome: TurnOutcome): TurnOutcome {
  return { ...outcome, error: outcome.error ?? reportsOf(state).errors.get(turnId) };
}

/** A turn is about to be started: nothing Codex said of earlier turns carries over to it. */
function beginTurnReports(state: CodexState): void {
  state.turnReports = { early: new Map(), errors: new Map() };
}

/** Codex's `error` notice for `turnId`, after which it will not retry: that turn's reason if it fails without one. */
function noteTurnError(state: CodexState, turnId: string, message: string): void {
  reportsOf(state).errors.set(turnId, message);
}

/** A completion Codex sent for the turn it names `turnId`. */
function completeNamedTurn(state: CodexState, turnId: string, outcome: TurnOutcome): void {
  if (state.activeTurnDone === undefined) {
    return;
  }
  if (state.activeTurnId === undefined) {
    reportsOf(state).early.set(turnId, outcome);
    return;
  }
  if (turnId === state.activeTurnId) {
    endActiveTurn(state, withNoticedReason(state, turnId, outcome));
  }
}

/**
 * `turn/start` was answered naming `turnId`: the running turn is that one, and a completion Codex sent for it first
 * ends it now. An answer naming no turn leaves a turn no completion could ever end, so it ends at once as failed.
 */
function nameStartedTurn(state: CodexState, turnId: string | undefined): void {
  const { early } = reportsOf(state);
  const completed = early.get(turnId ?? "");
  early.clear();
  if (turnId === undefined) {
    endActiveTurn(state, { status: "failed", error: "codex started the turn without naming it" });
    return;
  }
  state.activeTurnId = turnId;
  if (completed !== undefined) {
    endActiveTurn(state, withNoticedReason(state, turnId, completed));
  }
}

/** The running turn's Codex is gone: the turn ends as failed with `reason`. */
function endTurnAsLost(state: CodexState, reason: string): void {
  endActiveTurn(state, { status: "failed", error: reason });
}

export { beginTurnReports, completeNamedTurn, endTurnAsLost, nameStartedTurn, noteTurnError };
