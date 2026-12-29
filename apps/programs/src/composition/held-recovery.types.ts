import type { HeldToolState } from "../run/held-tool-state.adapter.ts";

/** A settled run that still holds something: why its cleanup failed, and what is known of each tool. */
interface StillHeld {
  readonly run: string;
  readonly reason: string;
  readonly tools: readonly HeldToolState[];
}

interface RecoverOptions {
  /** Stop a tool that is alive or whose state is not known. Without it, only tools proven gone are cleaned up. */
  readonly isStopAllowed: boolean;
}

interface HeldRecovery {
  /** Finishes the cleanup of `run`. Answers what still holds it, or nothing once it holds nothing. */
  recover(run: string, options: RecoverOptions): Promise<StillHeld | undefined>;
}

export type { HeldRecovery, RecoverOptions, StillHeld };
