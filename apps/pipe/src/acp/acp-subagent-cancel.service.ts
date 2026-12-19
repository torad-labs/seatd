import { type PipeTimer, SYSTEM_TIMER } from "../pipe/pipe-timer.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { resolveTrackedTaskId } from "./acp-subagent-bindings.service.ts";
import { whenTaskEnds } from "./acp-subagent-stop.service.ts";
import { waitOnTimer } from "./acp-timer.service.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";
import { completeTrackedTask, type ExternalTaskCompletion } from "./acp-turn-tasks.service.ts";

/*
 * A Desktop stop made of a subagent (`acp-session-stop.service.ts`): its cancel is written to `agy`, and `agy` is
 * then waited on to confirm, over ACP, that the subagent ended. Neither wait is `agy`'s to keep open. A cancel
 * written to an `agy` that has stopped reading is never finished being written, and one `agy` read may never be
 * confirmed. So one deadline bounds the two together, the drawer's close ends either, and the stop is answered once,
 * with whichever of these came first:
 * - `stopped`: the cancel reached `agy`, and ACP then confirmed the subagent's end;
 * - `pending`: the cancel reached `agy`, and no end was confirmed when the deadline came or the drawer closed;
 * - `undelivered`: the cancel had not reached `agy` when the deadline came or the drawer closed. Whether `agy` will
 *   ever read it is not known, so the row is held to what a stop not seen to take effect is held to;
 * - `unsent`: the cancel was refused, and nothing was written;
 * - `gone`: ACP ended the subagent's row before the cancel reached `agy`.
 * Only `stopped` is a success. What becomes of a cancel after its stop was answered changes no answer: a write that
 * fails later is told to the log, and the row's end, when ACP confirms it, is the row's own (`lateEnd`).
 *
 * From the moment a stop is begun of a subagent, only ACP ends its row: the end of its spawn's own call, or `agy`'s
 * own kill of it. `agy` writes a subagent's report to the parent's transcript when the subagent has finished and when
 * it asks for guidance and works on, and nothing tells the two apart. So a report read from then on ends nothing
 * (`completeReportedTask`): the row stays, and the stop is never called done on it. Two things hold the row to that,
 * and neither stands for the other:
 * - the attempt itself (`cancelAttempts`), from before the first byte of the cancel is written until the stop is
 *   answered. It says nothing of delivery: a cancel still being written may be read by `agy` at any moment;
 * - the marks the stop leaves on the row as far as it got: delivered, or not seen to take effect. They outlast the
 *   attempt.
 * A stop whose cancel was refused, or whose write failed, sent `agy` nothing and leaves neither: the row is again
 * what it was before the stop.
 */

/** What a stop that had a conversation to cancel came to, as `acp-session-stop.policy.ts` answers Desktop for it. */
type SubagentCancelOutcome = "stopped" | "pending" | "undelivered" | "unsent" | "gone";

/** What a stop is made through: `agy`'s pipe, and the drawer that shows the subagent's row. */
interface SubagentCancelEdges {
  /**
   * Writes the cancel to `agy`: `true` once `agy`'s pipe has taken all of it, `false` or nothing when it could not
   * be written. It may never settle.
   */
  send(): Promise<boolean> | undefined;
  /**
   * The wait for the row's end: `true` once it has ended, `false` when its drawer closes first. Nothing for a
   * subagent with no row.
   */
  rowEnd(): Promise<boolean> | undefined;
  /** The cancel reached `agy`: the end ACP confirms next is this stop. False when the row ended before it did. */
  noteDelivered(): boolean;
  /** The stop was not seen to take effect: the row stays, running as far as anything shows. */
  noteUnconfirmed(): void;
  /** How long (ms) the cancel's delivery and `agy`'s confirmation may take together. */
  readonly withinMs: number;
  /** The clock the deadline runs on (`AcpSessionDeps.turnTimer`). */
  readonly turnTimer?: PipeTimer | undefined;
  log(line: string): void;
}

interface SubagentCancelled {
  readonly outcome: SubagentCancelOutcome;
  /**
   * For a stop left waiting (`pending`, `undelivered`): `true` once the row has ended, `false` when its drawer
   * closed first.
   */
  readonly lateEnd?: Promise<boolean> | undefined;
}

/** What became of the write: all of it taken, refused, or failed with an error the stop's caller is owed. */
type Delivery =
  | { readonly kind: "written" }
  | { readonly kind: "refused" }
  | { readonly kind: "failed"; readonly error: unknown };

const EXPIRED = Symbol("expired");

/** One timer for the whole stop: what is left of it after the cancel's delivery is what its confirmation gets. */
function deadlineOf(
  timer: PipeTimer,
  ms: number,
): { readonly expired: Promise<typeof EXPIRED>; clear(): void } {
  const wait = waitOnTimer(timer, ms);
  return { expired: wait.done.then((): typeof EXPIRED => EXPIRED), clear: wait.cancel };
}

/** The write as something that only ever settles, so a failure after the stop was answered is never unhandled. */
async function deliveryOf(edges: SubagentCancelEdges): Promise<Delivery> {
  try {
    if ((await edges.send()) === true) {
      return { kind: "written" };
    }
    return { kind: "refused" };
  } catch (error: unknown) {
    return { kind: "failed", error };
  }
}

/** The stop was answered with its cancel still unwritten: a failure of that write is the log's to hear. */
function noteLateDelivery(edges: SubagentCancelEdges, sending: Promise<Delivery>): void {
  const tell = (error: unknown): void => {
    edges.log(`seatd-pipe: a subagent cancel not delivered in time failed later (${describeError(error)})`);
  };
  void sending.then((delivery: Delivery): void => {
    if (delivery.kind === "failed") {
      tell(delivery.error);
    }
  }, tell);
}

/** The cancel reached `agy`: waits what is left of the deadline for the row's end. */
async function confirmWithin(
  edges: SubagentCancelEdges,
  wait: { readonly ended: Promise<boolean>; readonly expired: Promise<typeof EXPIRED> },
): Promise<SubagentCancelled> {
  if (!edges.noteDelivered()) {
    return { outcome: "gone" };
  }
  const confirmed = await Promise.race([wait.ended, wait.expired]);
  if (confirmed === true) {
    return { outcome: "stopped" };
  }
  edges.noteUnconfirmed();
  return { outcome: "pending", lateEnd: wait.ended };
}

/**
 * Sends the subagent's cancel and waits for ACP to confirm that subagent's end, both within one deadline. A write
 * that fails with an error fails the stop with it, as it does a stop that is not bounded.
 */
async function cancelSubagentWithin(edges: SubagentCancelEdges): Promise<SubagentCancelled> {
  const ended = edges.rowEnd();
  if (ended === undefined) {
    return { outcome: "gone" };
  }
  const deadline = deadlineOf(edges.turnTimer ?? SYSTEM_TIMER, edges.withinMs);
  try {
    const sending = deliveryOf(edges);
    const first = await Promise.race([sending, ended, deadline.expired]);
    if (first === true) {
      return { outcome: "gone" };
    }
    if (first === false || first === EXPIRED) {
      noteLateDelivery(edges, sending);
      edges.noteUnconfirmed();
      return { outcome: "undelivered", lateEnd: ended };
    }
    if (first.kind === "failed") {
      throw first.error;
    }
    if (first.kind === "refused") {
      return { outcome: "unsent" };
    }
    return await confirmWithin(edges, { ended, expired: deadline.expired });
  } finally {
    deadline.clear();
  }
}

/** A subagent's cancel as the session hands it over: how it is written to `agy`, and how long the stop may take. */
interface SubagentCancelRequest {
  /**
   * Writes the cancel to `agy`: `true` once `agy`'s pipe has taken all of it, `false` or nothing when it could not
   * be written. It may never settle, which is why the stop is bounded here and not by the write.
   */
  send(): Promise<boolean> | undefined;
  /** How long (ms) the cancel's delivery and `agy`'s confirmation of the end may take together. */
  readonly withinMs: number;
}

/** The marks a stop leaves on the row of its task, which the drawer keeps (`acp-turn-stop.service.ts`). */
interface SubagentStopMarks {
  /** The cancel reached `agy`: the end ACP confirms next is this stop. */
  noteDelivered(): void;
  /** The stop was not seen to take effect: the row stays, running as far as anything shows. */
  noteUnconfirmed(): void;
}

/** A stop being made of one row: the row Desktop was shown, not whatever later bears the task's key. */
interface CancelAttempt {
  readonly taskId: string;
  readonly rowId: string;
}

/** The stops being made on each drawer, from before their cancel is written until they are answered. */
const cancelAttempts = new WeakMap<DrawerState, Set<CancelAttempt>>();

/**
 * A stop of the task's row begins: until `lift` is called, only ACP ends that row. Nothing is held for a task with
 * no row.
 */
function beginCancelAttempt(state: DrawerState, taskId: string): () => void {
  const rowId = state.trackedTasks.get(taskId)?.rowId;
  if (rowId === undefined) {
    return (): void => undefined;
  }
  const attempts = cancelAttempts.get(state) ?? new Set<CancelAttempt>();
  cancelAttempts.set(state, attempts);
  const attempt: CancelAttempt = { taskId, rowId };
  attempts.add(attempt);
  return (): void => {
    attempts.delete(attempt);
  };
}

/** Whether a stop is being made of this very row, whatever has become of its cancel so far. */
function isCancelUnderWay(
  state: DrawerState,
  row: { readonly taskId: string; readonly rowId: string },
): boolean {
  for (const attempt of cancelAttempts.get(state) ?? []) {
    if (attempt.taskId === row.taskId && attempt.rowId === row.rowId) {
      return true;
    }
  }
  return false;
}

/**
 * Makes a Desktop stop of a subagent of this drawer: sends its cancel and waits for ACP to confirm its end, both
 * within the one deadline. The row is held to ACP's word from before the cancel is written, by the attempt, and is
 * marked as far as the stop got: as stopped once the cancel reached `agy`, so the end ACP confirms next is that
 * stop, and as a stop not seen to take effect when the deadline or the drawer's close came first. The marks are left
 * before the attempt is lifted, so the row is never without one of the two in between. A task with no row ended
 * before the stop was made.
 */
async function cancelSubagent(
  state: DrawerState,
  taskId: string,
  stop: SubagentCancelRequest & SubagentStopMarks,
): Promise<SubagentCancelled> {
  const lift = beginCancelAttempt(state, taskId);
  try {
    return await cancelSubagentWithin({
      send: (): Promise<boolean> | undefined => stop.send(),
      rowEnd: (): Promise<boolean> | undefined => {
        if (!state.trackedTasks.has(taskId)) {
          return undefined;
        }
        return whenTaskEnds(state, taskId);
      },
      noteDelivered: (): boolean => {
        if (!state.trackedTasks.has(taskId)) {
          return false;
        }
        stop.noteDelivered();
        return true;
      },
      noteUnconfirmed: (): void => stop.noteUnconfirmed(),
      withinMs: stop.withinMs,
      turnTimer: state.deps.turnTimer,
      log: (line: string): void => state.deps.log?.(line),
    });
  } finally {
    lift();
  }
}

/**
 * Whether a Desktop stop of the subagent this name is bound to is being made, or was made, and ACP has not confirmed
 * its end: its cancel is being written to `agy`, or the row is marked with how far a cancel got.
 */
function isStopUnconfirmed(state: DrawerState, name: string): boolean {
  const taskId = resolveTrackedTaskId(state, name);
  const tracked = state.trackedTasks.get(taskId ?? "");
  if (taskId === undefined || tracked?.taskType !== "local_agent") {
    return false;
  }
  return (
    tracked.isStopped === true ||
    tracked.isStopPending === true ||
    isCancelUnderWay(state, { taskId, rowId: tracked.rowId })
  );
}

/**
 * Ends a task on what `agy`'s transcript says of it: a task's own banner, or a conversation's report. Not a subagent
 * a stop was made of: its report may be a request for guidance, so only ACP ends that row.
 */
function completeReportedTask(state: DrawerState, name: string, completion: ExternalTaskCompletion): boolean {
  if (isStopUnconfirmed(state, name)) {
    return false;
  }
  return completeTrackedTask(state, name, completion);
}

export type { SubagentCancelled, SubagentCancelRequest };
export { cancelSubagent, completeReportedTask, isStopUnconfirmed };
