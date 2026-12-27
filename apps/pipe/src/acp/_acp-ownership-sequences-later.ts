import type { Control } from "./_acp-ownership-controls.ts";
import {
  type Amid,
  FIRST_STEP,
  type Kept,
  LAST_STEP,
  LATER_STEP,
  type ModelOp,
  type TurnEnd,
} from "./_acp-ownership-model-ops.ts";
import {
  announced,
  backgrounded,
  CARRIED,
  DUPLICATED,
  ended,
  LAUNCHED,
  LEFT,
  LOSE,
  type Named,
  opened,
  PROMPT,
  RESUMED,
  stopped,
  turnEnded,
  witnessed,
} from "./_acp-ownership-sequences.ts";

/*
 * More named sequences of the ownership oracle and their controls (`_acp-ownership-sequences.ts`,
 * `_acp-ownership-controls.ts`): evidence that is away for a while or for good, an owner record whole but for a
 * field that says nothing, a command that runs on through the stop signal, an answer that comes after its turn, a
 * refusal of which one write is not there when the session is resumed, an owner record changed under a start at
 * work, a launcher the host does not answer for, and two calls left running under one task name. Rows and commands
 * are numbered as in every run: row 0 is the row of the call the first prompt is left open on.
 */

/** Command 0 runs on through the stop signal, for call `b`'s first use. */
const STUBBORN: ModelOp = { kind: "witness", call: "b", step: FIRST_STEP, isStubborn: true };
const FAILED: ModelOp = { kind: "fail", call: "b" };
/** The stop mark of command 0, gone for good. */
const EXITED: ModelOp = { kind: "exit", shell: 0 };
const MARK_LOST: ModelOp = { kind: "damage", target: { record: "mark", shell: 0 }, how: "lost" };

/**
 * The id's first use is answered as done and then launched as command 0. Its name record is not there while `agy`
 * draws the id's second use (row 1), and is back after. That use is answered as left running as the task the first
 * use's launch was announced as (row 2), with no launch of its own.
 */
const REUSED_AWAY: readonly ModelOp[] = [
  announced("b", FIRST_STEP),
  ended("b"),
  LAUNCHED,
  { kind: "damage", target: { record: "name", folder: 0, of: "b" }, how: "hidden" },
  opened("b"),
  { kind: "repair", fault: 0 },
  backgrounded("b", FIRST_STEP),
];

/** Command 0 is stopped once as the task's row 1 and runs on; its connection is then lost. */
const STOPPED_ONCE: readonly ModelOp[] = [STUBBORN, backgrounded("b", FIRST_STEP), stopped(1), LOSE];

/** Row 1 is bound to command 0, row 2 is another name's claim on that launch, and the claim's row is refused. */
const CLAIM_REFUSED: readonly ModelOp[] = [
  ...LEFT,
  { kind: "claim", shell: 0, isBound: false },
  LOSE,
  stopped(2),
];

/** Every set of a Stop's first two writes kept, in the order of their paths: each prefix of either order. */
const KEPT_OF_TWO: readonly (readonly Kept[])[] = [
  ["undone", "undone"],
  ["kept", "undone"],
  ["undone", "kept"],
  ["midway", "undone"],
];

/**
 * The claim's refusal, and the signal of command 0 that runs on through it, each pressed with only some of what it
 * wrote kept on disk (`_acp-ownership-reverts.ts`), and the row stopped again in the session resumed.
 */
const UNWRITTEN: readonly Named[] = KEPT_OF_TWO.flatMap((kept) => [
  {
    name: `a launch two rows claim, refused, with only the refusal's writes ${kept} kept in the session resumed`,
    ops: [...CLAIM_REFUSED.slice(0, -1), { kind: "unwritten", row: 2, kept }, stopped(2), stopped(1)],
  },
  {
    name: `a command that runs on through the stop signal, with only that Stop's writes ${kept} kept in the session resumed`,
    ops: [STUBBORN, backgrounded("b", FIRST_STEP), { kind: "unwritten", row: 1, kept }, stopped(1)],
  },
]);

/** A turn ends over call `b`'s running first use, Desktop prompts again, and the id's next use (row 1) runs. */
function nextTurnRunning(by: TurnEnd): readonly ModelOp[] {
  return [witnessed("b", FIRST_STEP), turnEnded(by), PROMPT, witnessed("b", LATER_STEP)];
}

/** The second folder's owner record, with its session's id saying nothing. */
function rivalOwnerSays(how: "sessionEmpty" | "sessionBlank" | "sessionNull"): ModelOp {
  return { kind: "damage", target: { record: "owner", folder: 1 }, how };
}

/** How the owner record of the first folder changes under a start at work on the folder, in a sequence's name. */
const CHANGES: readonly { readonly how: Amid["how"]; readonly said: string }[] = [
  { how: "refused", said: "is opened to others" },
  { how: "session", said: "comes to name another session" },
  { how: "lost", said: "is gone" },
];

/** A start, and the first folder's owner record changed while it is at work on the folder. */
function restartedAmid(start: "resume" | "begin", at: Amid["at"], how: Amid["how"]): ModelOp {
  return { kind: "restart", start, amid: { at, folder: 0, how } };
}

/** Row 1's folder is taken over by the session resumed, and its owner record changes before it is written as taken. */
const TAKEN_AMID: readonly Named[] = CHANGES.map(({ how, said }) => ({
  name: `a carried folder whose owner record ${said} while the session resumed is taking it over`,
  ops: [...CARRIED, restartedAmid("resume", "adoption", how), stopped(1)],
}));

/** Command 0 has exited, another session's start sweeps its folder, and the owner record changes before it is removed. */
const SWEPT_AMID: readonly Named[] = CHANGES.map(({ how, said }) => ({
  name: `a folder nothing runs from whose owner record ${said} while another session's start is sweeping it`,
  ops: [...CARRIED, EXITED, restartedAmid("begin", "removal", how)],
}));

const NAMED_LATER: readonly Named[] = [
  {
    name: "a bare failure cannot close a cancelled turn's command when both hook id and task step recur",
    ops: [
      witnessed("b", FIRST_STEP),
      turnEnded("cancel"),
      backgrounded("b", FIRST_STEP),
      STUBBORN,
      stopped(0),
      FAILED,
      stopped(0),
    ],
  },
  {
    name: "a failure after a reused hook id cannot close the earlier background launch",
    ops: [
      witnessed("b", LAST_STEP),
      turnEnded("cancel"),
      backgrounded("b", LAST_STEP),
      { kind: "witness", call: "b", step: LATER_STEP, isStubborn: true },
      stopped(0),
      FAILED,
    ],
  },
  {
    name: "a call id used again while its name record is not there, on the connection",
    ops: [...REUSED_AWAY, stopped(2)],
  },
  {
    name: "a call id used again while its name record is not there, after the connection is lost",
    ops: [...REUSED_AWAY, LOSE, stopped(2)],
  },
  {
    name: "a call id used again while its name record is not there, in the session resumed",
    ops: [...REUSED_AWAY, LOSE, ...RESUMED, stopped(2)],
  },
  {
    name: "a row id two folders record, the second folder's owner naming an empty session",
    ops: [...DUPLICATED, rivalOwnerSays("sessionEmpty"), ...RESUMED, stopped(1)],
  },
  {
    name: "a row id two folders record, the second folder's owner naming a session of spaces",
    ops: [...DUPLICATED, rivalOwnerSays("sessionBlank"), ...RESUMED, stopped(1)],
  },
  {
    name: "a row id two folders record, the second folder's owner naming no session",
    ops: [...DUPLICATED, rivalOwnerSays("sessionNull"), ...RESUMED, stopped(1)],
  },
  {
    name: "a command that runs on through the stop signal, its stop mark lost before it is stopped again",
    ops: [...STOPPED_ONCE, MARK_LOST, ...RESUMED, stopped(1)],
  },
  {
    name: "a command that runs on through the stop signal, its call answered as failed after the Stop",
    ops: [STUBBORN, stopped(0), FAILED],
  },
  {
    name: "an open call whose row record cannot be read when agy says the call is over",
    ops: [{ kind: "damage", target: { record: "row", row: 0 }, how: "refused" }, ended("b")],
  },
  {
    name: "a running call whose turn was interrupted, answered afterwards as left running",
    ops: [witnessed("b", FIRST_STEP), turnEnded("cancel"), backgrounded("b", FIRST_STEP)],
  },
  {
    name: "a running call whose turn agy ended by itself, answered afterwards as left running",
    ops: [witnessed("b", FIRST_STEP), turnEnded("itself"), backgrounded("b", FIRST_STEP)],
  },
  {
    name: "a running call answered as left running after the next turn's use of its id has begun to run",
    ops: [...nextTurnRunning("cancel"), { kind: "answerPrior", call: "b", step: FIRST_STEP }],
  },
  {
    // The refusal wrote both rows' records; the folder the session resumed over holds only the bound row's.
    name: "a launch two rows claim, refused, with the waiting row's record as it was before the refusal in the session resumed",
    ops: [...CLAIM_REFUSED, { kind: "revert", row: 2 }, stopped(2)],
  },
  ...TAKEN_AMID,
  ...SWEPT_AMID,
  ...UNWRITTEN,
  {
    name: "a launcher the host does not answer for at one read, and answers for again as the same process",
    ops: [witnessed("b", FIRST_STEP), { kind: "launcher", becomes: "unreadOnce" }],
  },
];

/** A Stop that was refused, and ended nothing. */
const REFUSED = { answer: "refused", ended: 0 } as const;
const DONE = { answer: "stopped", ended: 1 } as const;
/** The row of the task call `b` owns beside call `other`'s of the same name. */
const OWNED_TASK_ROW = 3;

const CONTROLS_LATER: readonly Control[] = [
  {
    name: "a command that runs on through the stop signal is sent it once, and once only when it is stopped again",
    ops: [STUBBORN, stopped(0), stopped(0)],
    comes: { stops: [REFUSED, REFUSED], running: 1, signals: [1] },
  },
  {
    name: "a command that runs on through the stop signal, carried with its stop mark, is not sent it again",
    ops: [...STOPPED_ONCE, ...RESUMED, stopped(1)],
    comes: { stops: [REFUSED, REFUSED], running: 1, signals: [1] },
  },
  {
    // The next use is left running as the task of its own step (row 2), which is what tells its launch from the
    // first use's: both were announced under the one call id.
    name: "the next turn's use of a call id, left running as its own task, is stopped and the earlier use runs on",
    ops: [...nextTurnRunning("cancel"), backgrounded("b", LATER_STEP), stopped(2)],
    comes: { stops: [DONE], running: 1 },
  },
  {
    // The change falls before the sweep's own read of the record, which then leaves the folder as it finds it.
    name: "a folder nothing runs from whose owner record is opened to others before another session's start reads it to sweep it stays",
    ops: [...CARRIED, EXITED, restartedAmid("begin", "adoption", "refused")],
    comes: { stops: [], running: 0, folders: 2 },
  },
  {
    name: "a folder nothing runs from, its owner record as written, is swept by another session's start",
    // The one folder left is the new session's own.
    ops: [...CARRIED, EXITED, { kind: "restart", start: "begin" }],
    comes: { stops: [], running: 0, folders: 1 },
  },
  {
    name: "a launcher the host answers for as another process is gone: its session is closed, and its command runs on",
    ops: [witnessed("b", FIRST_STEP), { kind: "launcher", becomes: "replaced" }],
    comes: { stops: [], running: 1, closed: 1 },
  },
  {
    // Call `other` is drawn (row 1), launched at the first step as command 0 and left running as that step's task
    // (row 2). Call `b` is launched at the same step as command 1 and left running as the same task: it owns a task
    // row of its own (row 3), and each task row is stopped through its own call's launch alone.
    name: "two calls left running under one task name: each keeps a row of its own, and a Stop of each ends that call's command alone",
    ops: [
      opened("other"),
      witnessed("other", FIRST_STEP),
      backgrounded("other", FIRST_STEP),
      ...LEFT,
      stopped(2),
      stopped(OWNED_TASK_ROW),
    ],
    comes: { stops: [DONE, DONE], running: 0 },
  },
  {
    name: "a launch two rows claim stays nobody's to stop in the session resumed, with every record written",
    ops: [...CLAIM_REFUSED, ...RESUMED, stopped(2), stopped(1)],
    comes: { stops: [REFUSED, REFUSED, REFUSED], running: 1 },
  },
];

export { CONTROLS_LATER, NAMED_LATER };
