import type { SwitchState } from "./pipe-model-switch-swap.types.ts";

/*
 * Which conversation a pipe seat's running program is on when the launcher replaces it (docs/architecture.md section 2.1):
 * a model switch resumes it, and a clear leaves it. Claude Code moves to a new conversation on `/clear` and says so
 * on its output before its session record catches up, so the id it said last wins over a record still naming an
 * earlier one.
 */

/**
 * The conversation the running program is on: the id it said last on its output when its session record is missing
 * or still names an earlier one, else its session record's, else the last one the launcher knew.
 */
async function learnSessionId(state: SwitchState): Promise<void> {
  const said = state.stdoutRelay?.takeSessionIdSaid();
  const pidSessionId = await state.deps.sessionIdOfPid(state.current.pid);
  const isPidStale =
    pidSessionId === undefined ||
    pidSessionId === state.sessionId ||
    said?.priorIds.has(pidSessionId) === true;
  if (said !== undefined && isPidStale) {
    state.sessionId = said.id;
  } else {
    state.sessionId = pidSessionId ?? state.sessionId ?? state.stdoutRelay?.sessionId();
  }
}

/** Reading the record claims no right to replace the program. The relay keeps the caller's line until this finishes. */
async function prepareSwap(state: SwitchState): Promise<void> {
  await state.swapsAllowed.promise;
  if (state.pendingSignal === undefined) {
    await learnSessionId(state);
  }
}

export { prepareSwap };
