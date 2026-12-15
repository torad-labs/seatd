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
}

/** A row Desktop is shown for a command of a connection, as that connection's launch witness records it. */
interface WitnessedRow {
  readonly rowId: string;
  /** The id Desktop knows the row's tool use by. */
  readonly toolUseId: string;
  /** The name the launch is recorded under. */
  readonly launchName: string;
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
