import { FIRST_STEP, LAST_STEP, LATER_STEP, type ModelOp, type TurnEnd } from "./_acp-ownership-model-ops.ts";
import type { Played } from "./_acp-ownership-played.ts";
import {
  announced,
  backgrounded,
  CARRIED,
  DUPLICATED,
  ended,
  LEFT,
  LOSE,
  launchedLate,
  ON_A_NAMED_MACHINE,
  opened,
  REOPEN,
  RESUMED,
  restarted,
  stopped,
  turnEnded,
  witnessed,
} from "./_acp-ownership-sequences.ts";
import type { FolderOrigin } from "./acp-carried-records.policy.ts";

/*
 * The controls of the named sequences (`_acp-ownership-sequences.ts`): beside each way a Stop went wrong, the same
 * play with nothing unknown in it, where the Stop must do its work. A control says what each of its Stops is answered
 * and how many commands of the row's own invocation it ends, how many of the run's commands run on after, and how
 * many of its connection folders are left, so that an oracle which only ever refused, or a fix that refuses what it
 * should stop, fails here.
 */

interface Control {
  readonly name: string;
  readonly ops: readonly ModelOp[];
  readonly origin?: FolderOrigin;
  /**
   * What must come of it; where it says, also what its commands that run on were sent, how many of its sessions
   * were closed, and how many of its folders are left. `accepted` is every violation the run shows, as it names
   * them: each must be an accepted exception, and a control that names none must show none.
   */
  readonly comes: Pick<Played, "stops" | "running"> &
    Partial<Pick<Played, "signals" | "closed" | "folders">> & { readonly accepted?: readonly string[] };
}

/** The row of the task the third use of call `b` is left running as, in the control of the call id used again. */
const LATER_TASK_ROW = 4;
/** A Stop that did its work: answered as done, having ended the one command of its row's own invocation. */
const DONE = { answer: "success", ended: 1 } as const;
/** A Stop that was refused, and ended nothing. */
const REFUSED = { answer: "refused", ended: 0 } as const;

/**
 * Command 0 is the first use's own, announced before its turn ended over it; command 1 is the id's next use's,
 * announced before `agy` draws that use. The first use's row is stopped as itself, and the next use's command runs on.
 */
function ownLaunchCutOff(by: TurnEnd, said: string): Control {
  return {
    name: `a command whose own launch was recorded when its turn ${said} is stopped, and the id's next use runs on`,
    ops: [witnessed("b", FIRST_STEP), turnEnded(by), announced("b", LAST_STEP), stopped(0)],
    comes: { stops: [DONE], running: 1 },
  };
}

const CONTROLS: readonly Control[] = [
  {
    // Both calls are announced as themselves, at steps of their own: command 0 is `b`'s, command 1 `other`'s.
    name: "a task whose own call was announced is stopped beside another call's command",
    ops: [
      opened("other"),
      witnessed("b", FIRST_STEP),
      backgrounded("b", FIRST_STEP),
      witnessed("other", LATER_STEP),
      stopped(2),
    ],
    comes: { stops: [DONE], running: 1 },
  },
  {
    // The second use (row 1) is answered as the first use's task (row 2). The third use (row 3) is announced at a
    // step of its own, runs as command 1 and is left running as that step's task (row 4).
    name: "a call id used again with its name record readable: a later use's own launch is stopped and the first runs on",
    ops: [
      ended("b"),
      launchedLate("b", FIRST_STEP),
      opened("b"),
      backgrounded("b", FIRST_STEP),
      opened("b"),
      witnessed("b", LATER_STEP),
      backgrounded("b", LATER_STEP),
      stopped(LATER_TASK_ROW),
    ],
    comes: { stops: [DONE], running: 1 },
  },
  {
    name: "a carried row with nothing unknown is stopped by the translator that lost its connection",
    ops: [...CARRIED, stopped(1)],
    comes: { stops: [DONE], running: 0 },
  },
  {
    name: "a launch that rows of two names claim, every record readable, is nobody's to stop",
    ops: [...LEFT, { kind: "claim", shell: 0, isBound: false }, LOSE, stopped(1), stopped(2)],
    comes: { stops: [REFUSED, REFUSED], running: 1 },
  },
  {
    // The second connection's command 1 runs beside it under the same call id and step, in a folder of its own.
    name: "a row id only one folder records is stopped in the session resumed, beside another folder's command",
    ops: [...CARRIED, REOPEN, witnessed("b", FIRST_STEP), LOSE, ...RESUMED, stopped(1)],
    comes: { stops: [DONE], running: 1 },
  },
  {
    name: "a row id two readable folders record is refused in the session resumed",
    ops: [...DUPLICATED, ...RESUMED, stopped(1)],
    comes: { stops: [REFUSED], running: 2 },
  },
  {
    name: "a folder recorded under this boot is adopted and its row stopped",
    ops: [...CARRIED, ...RESUMED, stopped(1)],
    origin: ON_A_NAMED_MACHINE,
    comes: { stops: [DONE], running: 0 },
  },
  {
    name: "an empty folder with its owner record as written is retired, and its command runs on",
    ops: [witnessed("b", FIRST_STEP), ended("b"), LOSE],
    comes: { stops: [], running: 1 },
  },
  {
    name: "a watched command that exits is retired with its folder's owner record as written",
    ops: [...CARRIED, REOPEN, { kind: "exit", shell: 0 }],
    comes: { stops: [], running: 0 },
  },
  {
    name: "a clear alone hands the session on, and its row is stopped",
    ops: [...CARRIED, restarted("succeed"), stopped(1)],
    comes: { stops: [DONE], running: 0 },
  },
  {
    name: "a resume alone hands the session on, and its row is stopped",
    ops: [...CARRIED, ...RESUMED, stopped(1)],
    comes: { stops: [DONE], running: 0 },
  },
  ownLaunchCutOff("cancel", "was interrupted"),
  ownLaunchCutOff("itself", "ended by agy itself"),
];

export type { Control };
export { CONTROLS };
