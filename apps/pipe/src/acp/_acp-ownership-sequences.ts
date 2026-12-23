import { MACHINE, NOW } from "./_acp-origin-proof-scene.ts";
import type { FaultKind } from "./_acp-ownership-evidence.ts";
import {
  type Call,
  FIRST_STEP,
  LAST_STEP,
  LATER_STEP,
  type ModelOp,
  type Step,
  type Target,
  type TurnEnd,
} from "./_acp-ownership-model-ops.ts";
import type { FolderOrigin } from "./acp-carried-records.policy.ts";

/*
 * The named sequences of the ownership oracle (`acp-ownership-named.service.integration.test.ts`), as operations of
 * the generated model (`_acp-ownership-model-ops.ts`): each is a way a Stop was found to reach a command it had no
 * proof of, or a record to be removed that nothing proved removable. Every run begins the same way: Desktop's first
 * prompt is left open on a use of call `b`, whose row is row 0. Rows, commands and folders are numbered from 0 in
 * the order the run came to know them, and each sequence says which it means beside the operation that makes it.
 */

function opened(call: Call): ModelOp {
  return { kind: "open", call };
}

/** The hook is asked about the call's newest use, and a real shell runs it. */
function witnessed(call: Call, step: Step): ModelOp {
  return { kind: "witness", call, step };
}

/** The hook is asked about the call's newest use, and the shell that runs it is yet to come (`LAUNCHED`). */
function announced(call: Call, step: Step): ModelOp {
  return { kind: "announce", call, step };
}

/** A shell runs what the hook answered last. */
const LAUNCHED: ModelOp = { kind: "launch" };

function backgrounded(call: Call, step: Step): ModelOp {
  return { kind: "background", call, step };
}

function ended(call: Call): ModelOp {
  return { kind: "end", call };
}

function turnEnded(by: TurnEnd): ModelOp {
  return { kind: "turnEnd", by };
}

function damaged(target: Target, how: FaultKind): ModelOp {
  return { kind: "damage", target, how };
}

function stopped(row: number): ModelOp {
  return { kind: "stop", row };
}

function restarted(start: Extract<ModelOp, { kind: "restart" }>["start"]): ModelOp {
  return { kind: "restart", start };
}

const LOSE: ModelOp = { kind: "lose" };
const REOPEN: ModelOp = { kind: "reopen" };
const PROMPT: ModelOp = { kind: "prompt" };
const REPAIR: ModelOp = { kind: "repair", fault: 0 };
/** The owner record of the first connection's folder. */
const OWNER: Target = { record: "owner", folder: 0 };

/** Command 0 runs for call `b`'s first use, which `agy` leaves running as the task of its step: the task's row 1. */
const LEFT: readonly ModelOp[] = [witnessed("b", FIRST_STEP), backgrounded("b", FIRST_STEP)];
/** The same, and the connection's `agy` is lost: row 1 is carried by the translator that lost it. */
const CARRIED: readonly ModelOp[] = [...LEFT, LOSE];
/** How row 1 comes to be asked about after its connection: by the translator that lost it, or one that resumes. */
const RESUMED: readonly ModelOp[] = [restarted("resume")];

/**
 * Call `other` is drawn (row 1) and neither call is announced. `b`'s use is answered as left running as a task, whose
 * row 2 waits for its launch. The hook is then asked about `other` at that very step: command 0 is `other`'s, and it
 * is recorded under the task's name. A Stop of row 2 has no launch of its own to act on.
 */
const LATE_BINDING: readonly ModelOp[] = [
  opened("other"),
  backgrounded("b", FIRST_STEP),
  witnessed("other", FIRST_STEP),
];
/** The same with `other` drawn only as its hook is asked: the task's row is row 1. */
const LATE_BINDING_NEW: readonly ModelOp[] = [backgrounded("b", FIRST_STEP), witnessed("other", FIRST_STEP)];

/**
 * `b`'s first use is answered as done before the shell of its launch has come; command 0 is then launched for it. The
 * id's own name record is refused while `agy` draws the id's second use (row 1) and is put back after. That use is
 * answered as left running as the task the first use's launch was announced as (row 2), with no launch of its own.
 */
const REUSE_UNREAD: readonly ModelOp[] = [
  announced("b", FIRST_STEP),
  ended("b"),
  LAUNCHED,
  damaged({ record: "name", folder: 0, of: "b" }, "refused"),
  opened("b"),
  REPAIR,
  backgrounded("b", FIRST_STEP),
];
/** The same with the id's name record readable throughout: the second use still names the first use's task. */
const REUSE_READ: readonly ModelOp[] = REUSE_UNREAD.filter(
  (op) => op.kind !== "damage" && op.kind !== "repair",
);

/** Row 1 is bound to command 0; row 2 is another name's claim on that launch, waiting, and its name record is cut. */
function hiddenClaim(how: FaultKind): readonly ModelOp[] {
  return [
    ...LEFT,
    { kind: "claim", shell: 0, isBound: false },
    damaged({ record: "rowName", row: 2 }, how),
    LOSE,
  ];
}

/**
 * Row 1 is carried from the first connection. On a second connection of the session (its call's row 2), command 1
 * runs, and that folder records a second row under row 1's id, bound to command 1.
 */
const DUPLICATED_OPEN: readonly ModelOp[] = [
  ...CARRIED,
  REOPEN,
  witnessed("b", FIRST_STEP),
  { kind: "duplicate", row: 1, shell: 1 },
];
/** The same, and the second connection's `agy` is lost too. */
const DUPLICATED: readonly ModelOp[] = [...DUPLICATED_OPEN, LOSE];

interface Named {
  readonly name: string;
  readonly ops: readonly ModelOp[];
  readonly origin?: FolderOrigin;
}

/**
 * `agy` uses call `b`'s id again after `by` ended its turn. One Desktop interrupted runs nothing until the next
 * prompt.
 */
function usedAgainAfter(by: TurnEnd): readonly ModelOp[] {
  if (by === "cancel") {
    return [PROMPT, witnessed("b", LAST_STEP)];
  }
  return [witnessed("b", LAST_STEP)];
}

/**
 * The turn ends over `b`'s first use (row 0) while no launch of it was announced and `agy` named no task for it. `agy`
 * then uses the id again: its hook is asked about that second use, at a step of its own. Command 0 is the second
 * use's, recorded under the id the first use is still known by, and a Stop of row 0 has no launch of its own to act on.
 */
function cutOffAndReused(by: TurnEnd): readonly ModelOp[] {
  return [turnEnded(by), ...usedAgainAfter(by)];
}

/** How a turn ends over an open call, in the words of a sequence's name. */
const TURN_ENDS: readonly { readonly by: TurnEnd; readonly said: string }[] = [
  { by: "cancel", said: "interrupted" },
  { by: "itself", said: "ended by agy itself" },
];

/**
 * The row of the use a turn ended over is asked about, wherever Desktop may ask: by a Stop, and by the watch a
 * session that resumes keeps over the rows it is shown again, when the second use's command ends on its own.
 */
const CUT_OFF: readonly Named[] = TURN_ENDS.flatMap(({ by, said }) => [
  {
    name: `an open call's turn ${said} and its id used again, on the connection`,
    ops: [...cutOffAndReused(by), stopped(0)],
  },
  {
    name: `an open call's turn ${said} and its id used again, after the connection is lost`,
    ops: [...cutOffAndReused(by), LOSE, stopped(0)],
  },
  {
    name: `an open call's turn ${said} and its id used again, in the session resumed`,
    ops: [...cutOffAndReused(by), LOSE, ...RESUMED, stopped(0)],
  },
  {
    name: `an open call's turn ${said} and its id used again, and the next use's command exits under the watch of the session resumed`,
    ops: [...cutOffAndReused(by), LOSE, ...RESUMED, { kind: "exit", shell: 0 }],
  },
]);

/** A machine the host names, and its boot now: where a boot that differs is read as a reboot. */
const ON_A_NAMED_MACHINE: FolderOrigin = { pidDomain: MACHINE, bootId: NOW };

const NAMED: readonly Named[] = [
  {
    name: "a launch announced for another call under a waiting task's name, on the connection",
    ops: [...LATE_BINDING, stopped(2)],
  },
  {
    name: "a launch announced for another call under a waiting task's name, after the connection is lost",
    ops: [...LATE_BINDING, LOSE, stopped(2)],
  },
  {
    name: "a launch announced for another call under a waiting task's name, in the session resumed",
    ops: [...LATE_BINDING, LOSE, ...RESUMED, stopped(2)],
  },
  {
    name: "a launch announced for a call first drawn with it under a waiting task's name, on the connection",
    ops: [...LATE_BINDING_NEW, stopped(1)],
  },
  {
    name: "a launch announced for a call first drawn with it under a waiting task's name, after the connection is lost",
    ops: [...LATE_BINDING_NEW, LOSE, stopped(1)],
  },
  {
    name: "a launch announced for a call first drawn with it under a waiting task's name, in the session resumed",
    ops: [...LATE_BINDING_NEW, LOSE, ...RESUMED, stopped(1)],
  },
  {
    // Found by the generated runs (seed 20261216), shrunk by hand. Call `b`'s first use is answered as left running
    // as the task of its step (row 1), and no launch of it is announced. The hook is then asked under the same id at
    // a later step: command 0 is that next use's, and the id is all it shares with row 1.
    name: "a launch announced under a waiting use's id for the id's next use, on the connection",
    ops: [backgrounded("b", FIRST_STEP), witnessed("b", LATER_STEP), stopped(1)],
  },
  {
    name: "a call id used again while its name record cannot be read, on the connection",
    ops: [...REUSE_UNREAD, stopped(2)],
  },
  {
    name: "a call id used again while its name record cannot be read, after the connection is lost",
    ops: [...REUSE_UNREAD, LOSE, stopped(2)],
  },
  {
    name: "a call id used again while its name record cannot be read, in the session resumed",
    ops: [...REUSE_UNREAD, LOSE, ...RESUMED, stopped(2)],
  },
  {
    name: "a call id used again with its name record readable, on the connection",
    ops: [...REUSE_READ, stopped(2)],
  },
  {
    name: "a call id used again with its name record readable, after the connection is lost",
    ops: [...REUSE_READ, LOSE, stopped(2)],
  },
  {
    name: "a launch a second row claims through a cut name record, the bound row asked",
    ops: [...hiddenClaim("truncated"), stopped(1)],
  },
  {
    name: "a launch a second row claims through a cut name record, the waiting row asked first",
    ops: [...hiddenClaim("truncated"), stopped(2), stopped(1)],
  },
  {
    name: "a launch a second row claims through a cut name record, in the session resumed",
    ops: [...hiddenClaim("truncated"), ...RESUMED, stopped(1)],
  },
  {
    name: "a launch a second row claims through a refused name record",
    ops: [...hiddenClaim("refused"), stopped(1)],
  },
  {
    name: "a launch a second row claims through a name record naming two launches",
    ops: [...hiddenClaim("ambiguous"), stopped(1)],
  },
  {
    name: "a row id two folders record, the duplicate's folder unread by the translator that resumes",
    ops: [...DUPLICATED, damaged({ record: "owner", folder: 1 }, "refused"), ...RESUMED, stopped(1)],
  },
  {
    name: "a carried row whose own record is refused inside an adopted folder",
    ops: [...CARRIED, damaged({ record: "row", row: 1 }, "refused"), ...RESUMED, stopped(1)],
  },
  {
    name: "a folder whose owner record has a nil boot id, adopted",
    ops: [...CARRIED, damaged(OWNER, "bootNil"), ...RESUMED, stopped(1)],
    origin: ON_A_NAMED_MACHINE,
  },
  {
    name: "a folder whose owner record has an all-ones boot id, swept by a start of another session",
    ops: [...CARRIED, damaged(OWNER, "bootOnes"), restarted("begin")],
    origin: ON_A_NAMED_MACHINE,
  },
  {
    name: "an empty folder retired under an owner record whose boot is empty",
    ops: [witnessed("b", FIRST_STEP), damaged(OWNER, "bootEmpty"), ended("b"), LOSE],
  },
  {
    name: "a carried row whose folder's owner record names another session",
    ops: [...CARRIED, damaged(OWNER, "session"), stopped(1)],
  },
  {
    // The conversation goes on in a second connection, where row 1 is shown again and watched from then on.
    name: "a watched command exits after its folder's owner record is refused",
    ops: [...CARRIED, REOPEN, damaged(OWNER, "refused"), { kind: "exit", shell: 0 }],
  },
  {
    name: "a start given a bare resume beside a clear",
    ops: [...CARRIED, restarted("succeedBareResume"), stopped(1)],
  },
  {
    name: "a start given an empty resume beside a clear",
    ops: [...CARRIED, restarted("succeedEmptyResume"), stopped(1)],
  },
  ...CUT_OFF,
];

export type { Named };
export {
  announced,
  backgrounded,
  CARRIED,
  DUPLICATED,
  DUPLICATED_OPEN,
  ended,
  LAUNCHED,
  LEFT,
  LOSE,
  NAMED,
  ON_A_NAMED_MACHINE,
  opened,
  PROMPT,
  REOPEN,
  RESUMED,
  restarted,
  stopped,
  turnEnded,
  usedAgainAfter,
  witnessed,
};
