import type { HeldToolState } from "../run/held-tool-state.adapter.ts";

/** A settled run that still holds something: why its cleanup failed, and what is known of each tool. */
interface StillHeld {
  readonly run: string;
  readonly reason: string;
  readonly tools: readonly HeldToolState[];
  /** Nothing frees this by itself: it stays until someone answers with `take`. */
  readonly isAnswerNeeded?: true;
}

/** A workspace a run needs that the failed cleanup of an earlier run still holds. */
interface WaitingOn extends StillHeld {
  readonly workspace: string;
}

/** The same as far as the store alone says, without asking the daemon about the tools. */
type StandsBehind = Omit<WaitingOn, "tools">;

interface RecoverOptions {
  /** Stop a tool that is alive or whose state is not known. Without it, only tools proven gone are cleaned up. */
  readonly isStopAllowed: boolean;
}

interface HeldRecovery {
  /** Finishes the cleanup of `run`. Answers what still holds it, or nothing once it holds nothing. */
  recover(run: string, options: RecoverOptions): Promise<StillHeld | undefined>;
  /** Finishes the cleanup of every such run whose tools the daemon has since seen end. Stops nothing. */
  sweep(): Promise<void>;
}

export type { HeldRecovery, RecoverOptions, StandsBehind, StillHeld, WaitingOn };
