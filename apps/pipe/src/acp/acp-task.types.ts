/*
 * The work Claude Desktop tracks beside a conversation for `seatd-pipe --acp`: a subagent (`local_agent`) or a
 * command (`local_bash`), and what Desktop shows of it.
 */

type TrackedTaskKind = "local_agent" | "local_bash";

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
  /** Desktop stopped it while its tool result was still to come: its end, when `agy` reports it, is a stop. */
  readonly isStopped?: boolean | undefined;
}

export type { TrackedTaskKind, TrackedTaskMeta };
