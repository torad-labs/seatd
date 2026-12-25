import type { StartedTurn } from "./codex-running-turn.policy.ts";

/* What a Codex runs, in a turn and after it: its commands, what they print and how they end, and its subagents. */

/**
 * What became of a background command Codex was asked to end: `ended`, every process of it seen gone; `refused`, Codex
 * says it runs no such command; `running`, some of it outlived being ended by force; `unseen`, Codex says it ended it
 * and nothing could be seen of its processes.
 */
type TerminalEnd = "ended" | "refused" | "running" | "unseen";

/** A command Codex started and has not said is over. */
interface CodexCommand {
  /** The thread that runs it: the session's, or a subagent's. */
  readonly threadId: string;
  /** Codex's own number for the terminal it runs in, which is no process id. */
  readonly terminal: string;
  readonly command: string;
  /** The name its task is known by, once its turn has ended without it. */
  task: string | undefined;
  /** The stop under way, if any, and what will have been seen of it: whoever asks for a stop meanwhile gets the same. */
  stopping: Promise<TerminalEnd> | undefined;
  /** How Codex said it ended while it was being stopped: its word counts if the stop turns out not to have ended it. */
  end: { readonly status: "completed" | "failed"; readonly summary: string } | undefined;
}

/** A subagent: a thread of its own in the same Codex, which goes on after the turn that started it. */
interface CodexAgent {
  /** What it was last given to do, or its name when Codex gives only that. */
  task: string | undefined;
  /** The turn it works in, once Codex has said it started; none while it does not work. */
  turn: StartedTurn | undefined;
}

/** The end of what a command printed, and how much it printed in all. */
interface CommandOutput {
  tail: string;
  totalBytes: number;
}

export type { CodexAgent, CodexCommand, CommandOutput, TerminalEnd };
