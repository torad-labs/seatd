import {
  isBypassSettled,
  type ModeRecord,
  modeAnswered,
  modeCarried,
  modeRequested,
  modeSaid,
  modeUnanswerable,
  newModeRecord,
} from "./pipe-mode-record.policy.ts";
import { permissionModeOfControlLine } from "./pipe-model-switch.policy.ts";
import { seatLineOf } from "./pipe-open-turn.policy.ts";
import type { SwitchStdoutRelay } from "./pipe-relay.types.ts";
import { BYPASS_MODE, permissionModeOfArgs } from "./pipe-start-model.policy.ts";

/*
 * A pipe seat's one permission-mode watch. It keeps the record (`pipe-mode-record.policy.ts`) of what Desktop asks
 * the running program, what the program answers and says, and the mode a replacement is started in. Everything in the
 * launcher that needs to know the session's mode reads this one watch: the model switch, to start a replacement in it,
 * and the start gate, to know whether this session's starts are applied at its own word. Two records built from the
 * same lines could disagree, and the session would then be in one mode and judged to be in another.
 *
 * Nothing but this file writes the record.
 */

/** How a program answers a mode Desktop asked it for: it takes the mode, or refuses it. */
interface ModeAnswer {
  accept(): void;
  refuse(): void;
  /** The program stopped before it answered, and the one that replaced it is asked for the same mode. */
  askedAgain(): void;
}

/** What the watch is told, and what it reads of the program's answers. Both are absent where nobody reads them. */
interface ModeWatchEdges {
  /** Takes what the program said of its mode since last taken; the relay keeps it until asked. */
  takeSaid?: (() => string | undefined) | undefined;
  /** Tells the watch how the program answered Desktop's request `line`. */
  onAccepted?: ((line: string, answer: ModeAnswer) => void) | undefined;
  /**
   * Tells the relay the program it reads has been replaced. Its stream may drain long after its replacement is live
   * and reading Desktop's stdin, and what it says of its mode while it drains is the word of a program that is gone.
   */
  endSaid?: (() => void) | undefined;
}

interface ModeWatch {
  /**
   * Desktop's control `line` is on its way to the running program. A `set_permission_mode` is recorded as asked and
   * settled by what the program answers. One no answer can be matched to counts as refused: it has no id, or
   * `isAskedAgain`, the program still owed an answer under its id when it came. Where nobody reads the program's
   * answers the mode counts by its asking, as it did before outcomes were read.
   */
  noteAsked(line: string, isAskedAgain: boolean): void;
  /** Moves the record on to a replacement program, settling what the program before it left unanswered. */
  carry(): void;
  /** The mode a replacement is started in; none means the first launch's own argv, mode and all. */
  carried(): string | undefined;
  /** Whether the session is settled in bypass permissions mode: a mode only asked for does not count. */
  isBypassSettled(): boolean;
}

/** What a launcher has of the seat's permission mode: its one watch, or whatever it reads the program's words from. */
interface ModeWatchReads {
  /** The seat's one watch, where the launcher keeps one; everything else here is read only without it. */
  readonly modes?: ModeWatch | undefined;
  readonly stdoutRelay?: Pick<SwitchStdoutRelay, "takeModeSaid" | "endProgramSaid"> | undefined;
  readonly openTurn?: { onAccepted(line: string, answer: ModeAnswer): void } | undefined;
}

/** The record of a first launch: its one-time bypass arguments (docs/architecture.md section 3) are a bypass. */
function launchModes(plainArgs: readonly string[], firstLaunchSuffix: readonly string[]): ModeRecord {
  if (firstLaunchSuffix.length > 0) {
    return newModeRecord(BYPASS_MODE);
  }
  return newModeRecord(permissionModeOfArgs(plainArgs));
}

function createModeWatch(launched: ModeRecord, edges: ModeWatchEdges = {}): ModeWatch {
  let record = launched;
  /** Taken before each thing asked or answered is recorded, so the record reads every word in the order it came. */
  const takeSaid = (): void => {
    const said = edges.takeSaid?.();
    if (said !== undefined) {
      record = modeSaid(record, said);
    }
  };
  const noteAsked = (line: string, isAskedAgain: boolean): void => {
    takeSaid();
    const mode = permissionModeOfControlLine(line);
    if (mode === undefined) {
      return;
    }
    if (edges.onAccepted === undefined) {
      record = modeSaid(record, mode);
      return;
    }
    const asked = seatLineOf(line);
    if (asked.kind !== "request" || isAskedAgain) {
      record = modeUnanswerable(record, mode);
      return;
    }
    const { requestId } = asked;
    record = modeRequested(record, requestId, mode);
    let { program } = record;
    const answered = (isAccepted: boolean): void => {
      // A replaced program's output may still be read after its replacement started: it settles nothing here.
      if (record.program !== program) {
        return;
      }
      takeSaid();
      record = modeAnswered(record, requestId, isAccepted);
    };
    edges.onAccepted(line, {
      accept: (): void => answered(true),
      refuse: (): void => answered(false),
      askedAgain: (): void => {
        record = modeRequested(record, requestId, mode);
        ({ program } = record);
      },
    });
  };
  return {
    noteAsked,
    carry: (): void => {
      takeSaid();
      record = modeCarried(record);
      edges.endSaid?.();
    },
    carried: (): string | undefined => record.carried,
    isBypassSettled: (): boolean => {
      takeSaid();
      return isBypassSettled(record);
    },
  };
}

/**
 * The seat's one watch where the launcher keeps one, and otherwise the watch this launcher builds for itself,
 * reading whichever of the program's words it is given. Reading none of them, the mode counts by its asking, as it
 * did before outcomes were read.
 */
function modeWatchOf(launched: ModeRecord, reads: ModeWatchReads): ModeWatch {
  const { modes, stdoutRelay, openTurn } = reads;
  if (modes !== undefined) {
    return modes;
  }
  return createModeWatch(launched, {
    takeSaid: (): string | undefined => stdoutRelay?.takeModeSaid(),
    endSaid: (): void => stdoutRelay?.endProgramSaid(),
    ...(openTurn !== undefined && {
      onAccepted: (line: string, answer: ModeAnswer): void => openTurn.onAccepted(line, answer),
    }),
  });
}

export type { ModeWatch };
export { createModeWatch, launchModes, modeWatchOf };
