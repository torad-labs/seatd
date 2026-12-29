/*
 * One record for each invocation `agy` makes on a connection of `seatd-pipe --agy`: a tool call, and the task `agy`
 * may leave of it. Desktop is shown up to two rows for an invocation (the call's, and the task's), and `agy` knows it
 * by up to two names (the call's id, and the `task-N` alias of the task). The record is what ties them, so a row is
 * never bound to its work by a title, an age or an order, and an outcome never reaches another invocation's row.
 */

/** What an invocation is: a command, a subagent, a workflow run, a schedule, or a tool that leaves nothing running. */
type LifecycleKind = "command" | "subagent" | "workflow" | "schedule" | "tool";

/** A schedule that fires once, or one that recurs, as the `schedule` call's own arguments say. */
type ScheduleKind = "timer" | "cron";

/**
 * Who holds what can stop the invocation: the launch the connection's witness recorded for a command, the subagent's
 * own conversation, a schedule seatd runs itself, a schedule only `agy` can cancel, or nobody.
 */
type ControlOwner = "launch" | "subagent" | "owned_schedule" | "native_schedule" | "none";

/**
 * Where an invocation stands:
 * - `foreground`: its call is open and holds the turn that made it;
 * - `released`: `agy` left it running as work of its own, which holds no turn;
 * - `unconfirmed`: its turn ended while it was in the foreground, by an interrupt or by itself, and no end of it has
 *   been seen;
 * - `ended`: an outcome was reported for it, by `agy` or by an exit that was seen.
 */
type LifecyclePhase = "foreground" | "released" | "unconfirmed" | "ended";

/**
 * What can happen to an invocation (`acp-task-lifecycle.policy.ts` holds the table). `interrupted` is its turn ending
 * from under its open call, however the turn ended (`TurnEnding`).
 */
type LifecycleEvent = "released" | "interrupted" | "ended";

/** How `agy` ended a turn over an open call: at an interrupt's request, or by its own word. */
type TurnEnding = "interrupted" | "turn_end";

interface TaskLifecycle {
  /** The connection the invocation was made on (`AgyConnection.generation`); none when the connection gives none. */
  readonly generation: string | undefined;
  /** The call id, which is the id `agy`'s launch hook is given; the task's own name when no call is known. */
  readonly callId: string;
  /** Which use of that call id on this connection: an id `agy` uses again begins a new invocation. */
  readonly sequence: number;
  /** The id Desktop knows the call by: the call id itself, or one of its own for an id used again. */
  readonly faceId: string;
  readonly kind: LifecycleKind;
  /** For a schedule, which kind its call's arguments made it. */
  readonly scheduleKind: ScheduleKind | undefined;
  /** False for a task known by its own name alone: no call of this connection was tied to it. */
  readonly hasCall: boolean;
  owner: ControlOwner;
  phase: LifecyclePhase;
  /** Why the command was left unconfirmed, so its later exit is not attributed to an interrupt that never came. */
  unconfirmedBy?: TurnEnding;
  /** Desktop's row for the call. */
  callRowId: string | undefined;
  /** Desktop's row for the task `agy` left of the call. */
  taskRowId: string | undefined;
  /** The second name `agy` gave the invocation when it left it running: `<conversation>/task-<step>`. */
  alias: string | undefined;
  /**
   * The turn its call was made in ended while the call was open, by an interrupt or by itself. `agy` may use the
   * call's id again from then on, so the id is asked for this invocation no more while `agy` has named it no task
   * (`acp-task-launch.service.ts`).
   */
  isTurnOver: boolean;
  /**
   * The leave to run the call, when `agy` asked for it here: `asked` while its card is open and `agy` has no answer,
   * `refused` once `agy` was told it may not (Desktop refused the card, the card was withdrawn, or the ask was
   * refused here with no card), and `given` for good once it was told it may or said the call is running. A call
   * `refused` was never run, so its turn's end ends its row and keeps nothing of it (`settleUnfinishedCall`). Nothing
   * for a call `agy` asked no leave for here: that call may be running, as far as anything shows.
   */
  leave: "asked" | "refused" | "given" | undefined;
  /** What Desktop is shown as the result of a call `refused` because the person declined it. */
  declined?: string | undefined;
  /**
   * The launch the connection's witness recorded for the invocation, by that launch's own token
   * (`acp-task-launch.service.ts`). Once it is a token it is never looked up again; `conflict` when what the witness
   * recorded cannot be one launch of this invocation alone, which is never undone; nothing while none is known yet.
   */
  launch: string | "conflict" | undefined;
  /** The launch known to have received TERM, even if the call gives way to a task before Stop replies. */
  signalledLaunch?: string;
  /**
   * `agy` answered the call as failed after this invocation's own Stop had signalled its launch, and that result was
   * accepted as what the signal did (`confirmedEnd`): it is told once the command is seen gone, as stopped.
   */
  isFailedAfterStop?: boolean;
}

/** The invocations of one connection, by each name and row they are known by. */
interface LifecycleLedger {
  /** Which `agy` connection the ledger is of, as that connection says; every log line names it. */
  readonly generation: string | undefined;
  /** The latest invocation of each call id. */
  readonly byCall: Map<string, TaskLifecycle>;
  readonly byFace: Map<string, TaskLifecycle>;
  readonly byAlias: Map<string, TaskLifecycle>;
  readonly byRow: Map<string, TaskLifecycle>;
  /** The invocation each launch token was bound to; a token is one invocation's, or nobody's. */
  readonly byLaunch: Map<string, TaskLifecycle>;
}

/** A row Desktop is shown for a command of a connection, as that connection's launch witness records it. */
interface WitnessedRow {
  readonly rowId: string;
  /** The name the session knows the row's tool use by: its call's id, or the task `agy` made of the call. */
  readonly toolUseId: string;
  /**
   * The name `agy` itself gave the invocation, which its launch was announced under: its task's name, or its call's
   * own id. Never the id Desktop knows the row by, which this translator may have made up.
   */
  readonly launchName: string;
  /**
   * The launch the invocation is bound to, by its token; `conflict` when what was recorded could not be one launch
   * of this invocation alone; nothing while no launch of it is known yet and `launchName` is this invocation's alone
   * to be looked up by; `unnamed` while none is known and it has no such name, because its only one is a call id that
   * `agy` has used for more than one invocation.
   */
  readonly launch: string | "conflict" | "unnamed" | undefined;
  readonly taskType: string;
  readonly isBackgrounded: boolean;
  /** What the row says. It is kept in this process alone, and never written. */
  readonly description: string;
  /**
   * Which invocation of its connection the row is of (`invocationOf`): the id `agy` gave its call, or the name of a
   * task no call was tied to, and which use of that it is. The rows of one invocation say one thing here, and no
   * other invocation's rows say it; a row recorded before this was written says nothing.
   */
  readonly invocation?: string | undefined;
  /**
   * The name `agy` gave the invocation's task, once it has left it running as one. A launch found under the call's
   * id after that is the invocation's only when it was announced as this task (`acp-launch-owner.policy.ts`).
   * Nothing while `agy` has named no task for it, and for a row recorded before this was written.
   */
  readonly task?: string | undefined;
  /**
   * The drawn call a task's row was left of, by the id Desktop knows that call by (`recordedCallOf`), so that the
   * row is shown again as that call's after its connection. Nothing for a call's own row.
   */
  readonly ofCall?: string | undefined;
  /** What a Stop of this invocation did, so that it outlives the connection (`RowStop`); nothing while none did. */
  readonly stop?: RowStop | undefined;
}

/**
 * What a Stop did to a row's invocation, as its record keeps it: `signalled` once the Stop's signal reached its
 * launch, and `failed` once `agy` then answered the call as failed and that result was accepted as the signal's doing.
 */
type RowStop = "signalled" | "failed";

/**
 * What a connection's witness holds under one name `agy` gave (a call's id, or a task's name): the one launch
 * recorded under it, by its token, with the id of the call the hook was asked about when it recorded it and the task
 * it announced the launch as (the step it was asked at; nothing when it was told none); `ambiguous`
 * when more than one launch claims the name; `unreadable` when what is there could not be read whole, which is never
 * taken for nothing being there; nothing when it is verified that nothing was recorded under the name.
 */
type NamedLaunch =
  | { readonly token: string; readonly callId: string; readonly task: string | undefined }
  | "ambiguous"
  | "unreadable"
  | undefined;

/** One part of what is recorded under a name, read the same three ways. */
type NamedPart = string | "ambiguous" | "unreadable" | undefined;

/**
 * What a connection's own launch witness recorded when `agy` asked its hook about a command. Each answer is one of
 * three: what was recorded, that it is verified nothing was, or that it could not be read. The witness is also told
 * of each row Desktop is shown for a command and of that row's end, so that a command that outlives the connection
 * still has its row (`acp-connection-witnesses.adapter.ts`).
 */
interface LaunchBindings {
  /** The call a task's name was announced with. It says which call a task is shown under, and binds no launch. */
  callOf(taskName: string): NamedPart;
  /** The token of the one launch recorded under a name `agy` itself gave. */
  readonly tokenOf?: ((name: string) => NamedPart) | undefined;
  /** The one launch recorded under a name, with the call it was recorded for: what a launch is bound by. */
  readonly bindingOf?: ((name: string) => NamedLaunch) | undefined;
  /**
   * What is recorded under a call's own id when the id is used again (`readCallBindingSync`): `unreadable`, too, when
   * nothing is there while a launch of the call is recorded under a task's name, so that history lost is not read as
   * none.
   */
  readonly callBindingOf?: ((callId: string) => NamedLaunch) | undefined;
  readonly noteRow?: ((row: WitnessedRow) => void) | undefined;
  readonly noteRowEnded?: ((rowId: string) => void) | undefined;
  /**
   * The launch an invocation was bound to is nobody's from now on. It is recorded as that, in one record of the
   * launch itself, before any row bound to it is recorded again as bound to none.
   */
  readonly refuseLaunch?: ((token: string) => void) | undefined;
}

export type {
  ControlOwner,
  LaunchBindings,
  LifecycleEvent,
  LifecycleKind,
  LifecycleLedger,
  LifecyclePhase,
  NamedLaunch,
  NamedPart,
  RowStop,
  ScheduleKind,
  TaskLifecycle,
  TurnEnding,
  WitnessedRow,
};
