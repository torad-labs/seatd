/*
 * The edges of a `seatd-pipe --agy` session beyond `acp.types.ts`'s `AcpSessionDeps`, which extends this: the
 * cancellation edge for a command `agy` runs, and what `get_context_usage` reads of `agy`'s context.
 */

/**
 * What stopping a command did. Only `stopped` and `pending` signalled anything, and only `stopped` saw an exit:
 * - `stopped`: its process group was signalled, and every process of that group was then seen to have ended;
 * - `pending`: its group was signalled and was not seen to end while the stop waited, so it may still run;
 * - `none`: its launch was witnessed and its group verified to hold no running process;
 * - `ambiguous`: more than one launch claims the task;
 * - `unidentified`: no launch of it was witnessed, which says nothing of whether it runs;
 * - `unverified`: its launch was witnessed, and the host would not say which processes are that launch's now;
 * - `unversioned`: its launch was recorded by another build, in a form this one does not read as a process.
 */
type CommandStop =
  | "stopped"
  | "pending"
  | "none"
  | "ambiguous"
  | "unidentified"
  | "unverified"
  | "unversioned";

/**
 * The command a `stop_task` names: the launch its invocation was bound to, by that launch's own token. The task is
 * named for the log alone, and is never looked up.
 */
interface CommandStopTarget {
  readonly taskId: string;
  /** The token the connection's hook gave the invocation; none for an invocation no launch was bound to. */
  readonly token: string | undefined;
}

/**
 * What a command stop did. A launch that was signalled and is not yet seen to end carries `ended`, which settles
 * `true` once its whole group is seen to have ended and `false` when its connection closes first, with nothing seen.
 */
type CommandStopResult =
  | { readonly outcome: "stopped" }
  | { readonly outcome: "pending"; readonly ended: Promise<boolean> }
  | { readonly outcome: Exclude<CommandStop, "stopped" | "pending"> };

/**
 * What one `agy` connection's own launch witness (`acp-launch-witness.adapter.ts`) does for the commands that
 * connection ran, and only for them: no other connection's calls are seen or stopped through it.
 */
interface ConnectionLaunches {
  /**
   * Stops only through a handle bound to this invocation. Without one, it must not signal or report exit. While a
   * launch already signalled is waited for, another stop of it waits on the same exit.
   */
  stopCommand(target: CommandStopTarget): Promise<CommandStopResult>;
  /**
   * Watches the witnessed launch and signals nothing: `true` once its whole group is seen gone, `false` when the
   * connection closes first. Nothing when the launch is not verified as this connection's, or it has no witness.
   */
  watchCommand?(target: CommandStopTarget): Promise<boolean> | undefined;
}

export type { CommandStop, CommandStopResult, CommandStopTarget, ConnectionLaunches };
