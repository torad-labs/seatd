import {
  modeAnswered,
  modeCarried,
  modeRequested,
  modeSaid,
  modeUnanswerable,
  newModeRecord,
} from "./pipe-mode-record.policy.ts";
import { permissionModeOfControlLine } from "./pipe-model-switch.policy.ts";
import type { SwitchState } from "./pipe-model-switch-swap.types.ts";
import { seatLineOf } from "./pipe-open-turn.policy.ts";
import { BYPASS_MODE, permissionModeOfArgs } from "./pipe-start-model.policy.ts";

/*
 * Keeps a pipe seat's permission-mode record (`pipe-mode-record.policy.ts`) for its model switches: what Desktop
 * asks the running program, what the program answers and says, and the mode a replacement is started in. This is
 * the one place the record is written.
 */

/** The record of a first launch: its one-time bypass arguments (32-pipe-seats.md section 3) are a bypass. */
function launchModes(
  plainArgs: readonly string[],
  firstLaunchSuffix: readonly string[],
): SwitchState["modes"] {
  if (firstLaunchSuffix.length > 0) {
    return newModeRecord(BYPASS_MODE);
  }
  return newModeRecord(permissionModeOfArgs(plainArgs));
}

/**
 * Takes what the program said of its mode since last taken. The relay keeps it until asked, so it is taken before
 * each thing asked or answered is recorded: the record then reads every word in the order it came.
 */
function noteModeSaid(state: SwitchState): void {
  const said = state.stdoutRelay?.takeModeSaid();
  if (said !== undefined) {
    state.modes = modeSaid(state.modes, said);
  }
}

/**
 * Desktop's control `line` is on its way to the running program, and the turn watch has it. A `set_permission_mode`
 * is recorded as asked, and settled by what the program answers. One no answer can be matched to counts as refused:
 * it has no id, or `isAskedAgain`, the program still owed an answer under its id when it came. Where nobody reads
 * the program's answers the mode counts by its asking, as it did before outcomes were read.
 */
function noteModeAsked(state: SwitchState, line: string, isAskedAgain: boolean): void {
  noteModeSaid(state);
  const mode = permissionModeOfControlLine(line);
  if (mode === undefined) {
    return;
  }
  if (state.openTurn === undefined) {
    state.modes = modeSaid(state.modes, mode);
    return;
  }
  const asked = seatLineOf(line);
  if (asked.kind !== "request" || isAskedAgain) {
    state.modes = modeUnanswerable(state.modes, mode);
    return;
  }
  const { requestId } = asked;
  state.modes = modeRequested(state.modes, requestId, mode);
  const { program } = state.modes;
  const answered = (isAccepted: boolean): void => {
    // A replaced program's output may still be read after its replacement started: its answer settles nothing here.
    if (state.modes.program !== program) {
      return;
    }
    // What the program said before it answered is the earlier word: it is taken first.
    noteModeSaid(state);
    state.modes = modeAnswered(state.modes, requestId, isAccepted);
  };
  state.openTurn.onAccepted(line, {
    accept: (): void => answered(true),
    refuse: (): void => answered(false),
  });
}

/** Moves the record on to a replacement program, settling what the program before it left unanswered. */
function carryModes(state: SwitchState): void {
  noteModeSaid(state);
  state.modes = modeCarried(state.modes);
}

export { carryModes, launchModes, noteModeAsked };
