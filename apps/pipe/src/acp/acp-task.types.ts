import type { ScheduleKind } from "./acp-task-lifecycle.types.ts";

/*
 * The work Claude Desktop tracks beside a conversation for `seatd-pipe --acp`: a subagent (`local_agent`) or a
 * command (`local_bash`), and what Desktop shows of it.
 */

type TrackedTaskKind = "local_agent" | "local_bash";

/** One row Desktop is told is running (`background_tasks_changed`). */
interface ActiveTaskSummary {
  readonly taskId: string;
  readonly taskType: TrackedTaskKind;
  readonly description: string;
}

interface TrackedTaskMeta {
  readonly taskType: TrackedTaskKind;
  readonly description: string;
  /** Started by a named invoke_subagent call on this drawer’s ACP connection, not a transcript projection. */
  readonly isAcpSpawn?: boolean;
  readonly subagentType: string | undefined;
  readonly isBackgrounded: boolean;
  /** The command line `agy` runs, for a `local_bash` task: how a stop finds its process. */
  readonly command?: string | undefined;
  /** Native agy scheduler task, projected as local_bash for Desktop but not backed by a shell. */
  readonly isNativeSchedule?: boolean | undefined;
  /** For a schedule's task, whether it fires once or recurs, as its `schedule` call's own arguments made it. */
  readonly scheduleKind?: ScheduleKind | undefined;
  /**
   * Desktop stopped it and its end is still to be told: a command seen to end whose tool result is still to come, or
   * a subagent whose cancel was sent and whose end is waited for. The end `agy` reports next is that stop, whatever
   * `agy` calls it.
   */
  readonly isStopped?: boolean | undefined;
  /**
   * Desktop's stop was not seen to take effect: a command signalled and not seen to end, or a subagent whose cancel
   * was sent and whose end was not told while the stop waited. It still runs, as far as anything shows. An end `agy`
   * then reports as anything but a success is that stop; a success is what the task did.
   */
  readonly isStopPending?: boolean | undefined;
}

export type { ActiveTaskSummary, TrackedTaskKind, TrackedTaskMeta };
