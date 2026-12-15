import { describeError } from "./acp-error.policy.ts";
import { resolveTrackedTaskId } from "./acp-subagent-bindings.service.ts";
import { whenTaskEnds } from "./acp-subagent-stop.service.ts";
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
 * - `gone`: the subagent's row ended by itself before the cancel reached `agy`.
 * Only `stopped` is a success. What becomes of a cancel after its stop was answered changes no answer: a write that
 * fails later is told to the log, and the row's end, when ACP confirms it, is the row's own (`lateEnd`).
 *
 * Once a stop is made of a subagent, only ACP ends its row: the end of its spawn's own call, or `agy`'s own kill of
 * it. `agy` writes a subagent's report to the parent's transcript when the subagent has finished and when it asks
 * for guidance and works on, and nothing tells the two apart. So a report read after the stop ends nothing
 * (`completeReportedTask`): the row stays, and the stop is never called done on it.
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
function deadlineOf(ms: number): { readonly expired: Promise<typeof EXPIRED>; clear(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<typeof EXPIRED>((resolve: (value: typeof EXPIRED) => void): void => {
    timer = setTimeout(resolve, ms, EXPIRED);
  });
  return { expired, clear: (): void => clearTimeout(timer) };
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
  const deadline = deadlineOf(edges.withinMs);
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

/**
 * Makes a Desktop stop of a subagent of this drawer: sends its cancel and waits for ACP to confirm its end, both
 * within the one deadline. The row is marked only as far as the stop got: as stopped once the cancel reached `agy`,
 * so the end ACP confirms next is that stop, and as a stop not seen to take effect when the deadline or the drawer's
 * close came first. A task with no row ended before the stop was made.
 */
function cancelSubagent(
  state: DrawerState,
  taskId: string,
  stop: SubagentCancelRequest & SubagentStopMarks,
): Promise<SubagentCancelled> {
  return cancelSubagentWithin({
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
    log: (line: string): void => state.deps.log?.(line),
  });
}

/**
 * Whether a Desktop stop was made of the subagent this name is bound to and ACP has not confirmed its end: its
 * cancel was handed to `agy`, and the row is marked with how far that got.
 */
function isStopUnconfirmed(state: DrawerState, name: string): boolean {
  const tracked = state.trackedTasks.get(resolveTrackedTaskId(state, name) ?? "");
  return (
    tracked?.taskType === "local_agent" && (tracked.isStopped === true || tracked.isStopPending === true)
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
