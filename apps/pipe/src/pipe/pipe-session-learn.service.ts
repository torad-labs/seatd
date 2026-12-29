import type { SwitchState } from "./pipe-model-switch-swap.types.ts";

/*
 * Which conversation and working folder a pipe seat's running program is on when the launcher replaces it
 * (docs/architecture.md section 2.1): a model switch resumes the conversation in that folder, and a clear leaves the
 * conversation while keeping the folder. Claude Code moves to a new conversation on `/clear` and says so on its output
 * before its session record catches up, so the id it said last wins over a record still naming an earlier one; and
 * Claude Code moves to a worktree on `EnterWorktree` by updating `cwd` in `<config>/sessions/<pid>.json` without any
 * Desktop `set_cwd`, so the live record's `cwd` updates the session's folder before the outgoing process is stopped.
 */

/**
 * The conversation and working folder the running program is on: the id it said last on its output when its session
 * record is missing or still names an earlier one, else its session record's, else the last one the launcher knew;
 * and any existing `cwd` recorded in `<config>/sessions/<pid>.json`.
 */
async function learnSessionRecord(state: SwitchState): Promise<void> {
  const said = state.stdoutRelay?.takeSessionIdSaid();
  const record = await state.deps.sessionRecordOfPid(state.current.pid);
  const pidSessionId = record?.sessionId;
  const isPidStale =
    pidSessionId === undefined ||
    pidSessionId === state.sessionId ||
    said?.priorIds.has(pidSessionId) === true;
  if (said !== undefined && isPidStale) {
    state.sessionId = said.id;
  } else {
    state.sessionId = pidSessionId ?? state.sessionId ?? state.stdoutRelay?.sessionId();
  }
  if (record?.cwd !== undefined) {
    state.settings.movedTo(record.cwd);
  }
}

/** Reading the record claims no right to replace the program. The relay keeps the caller's line until this finishes. */
async function prepareSwap(state: SwitchState): Promise<void> {
  await state.swapsAllowed.promise;
  if (state.pendingSignal === undefined) {
    await learnSessionRecord(state);
  }
}

export { prepareSwap };
