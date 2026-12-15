/*
 * One record for each invocation `agy` makes on a connection of `seatd-pipe --acp`: a tool call, and the task `agy`
 * may leave of it. Desktop is shown up to two rows for an invocation (the call's, and the task's), and `agy` knows it
 * by up to two names (the call's id, and the `task-N` alias of the task). The record is what ties them, so a row is
 * never bound to its work by a title, an age or an order, and an outcome never reaches another invocation's row.
 */

/** What an invocation is: a command, a subagent, a schedule, or a tool that leaves nothing running. */
type LifecycleKind = "command" | "subagent" | "schedule" | "tool";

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
 * - `unconfirmed`: its turn was interrupted while it was in the foreground, and no end of it has been seen;
 * - `ended`: an outcome was reported for it, by `agy` or by an exit that was seen.
 */
type LifecyclePhase = "foreground" | "released" | "unconfirmed" | "ended";

/** What can happen to an invocation (`acp-task-lifecycle.policy.ts` holds the table). */
type LifecycleEvent = "released" | "interrupted" | "ended";

interface TaskLifecycle {
  /** The connection the invocation was made on (`AcpConnection.generation`); none when the connection gives none. */
  readonly generation: string | undefined;
  /** The ACP call id, which is the id `agy`'s launch hook is given; the task's own name when no call is known. */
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
  /** Desktop's row for the call. */
  callRowId: string | undefined;
  /** Desktop's row for the task `agy` left of the call. */
  taskRowId: string | undefined;
  /** The second name `agy` gave the invocation when it left it running: `<conversation>/task-<step>`. */
  alias: string | undefined;
  /**
   * The launch the connection's witness recorded for the invocation, by that launch's own token
   * (`acp-task-launch.service.ts`). Once it is a token it is never looked up again; `conflict` when what the witness
   * recorded cannot be one launch of this invocation alone, which is never undone; nothing while none is known yet.
   */
  launch: string | "conflict" | undefined;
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
  /** The id Desktop knows the row's tool use by. */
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
}

/**
 * What a connection's own launch witness recorded when `agy` asked its hook about a command: the call the task name
 * was announced with. `ambiguous` when more than one launch claimed the name; nothing when none did. The witness is
 * also told of each row Desktop is shown for a command and of that row's end, so that a command that outlives the
 * connection still has its row (`acp-connection-witnesses.adapter.ts`).
 */
interface LaunchBindings {
  callOf(taskName: string): string | "ambiguous" | undefined;
  /**
   * The token of the one launch recorded under a name `agy` itself gave (a call's id, or a task's name); `ambiguous`
   * when more than one launch claims the name, nothing when none does.
   */
  readonly tokenOf?: ((name: string) => string | "ambiguous" | undefined) | undefined;
  readonly noteRow?: ((row: WitnessedRow) => void) | undefined;
  readonly noteRowEnded?: ((rowId: string) => void) | undefined;
}

export type {
  ControlOwner,
  LaunchBindings,
  LifecycleEvent,
  LifecycleKind,
  LifecycleLedger,
  LifecyclePhase,
  ScheduleKind,
  TaskLifecycle,
  WitnessedRow,
};
