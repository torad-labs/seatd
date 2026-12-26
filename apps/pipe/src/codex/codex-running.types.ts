import type { StartedTurn } from "./codex-running-turn.policy.ts";

/* What a Codex runs, in a turn and after it: its commands, what they print and how they end, its other steps, and its subagents. */

/**
 * What became of a background command Codex was asked to end: `ended`, every process of it seen gone; `refused`, Codex
 * says it runs no such command; `running`, some of it outlived being ended by force; `unseen`, its processes could
 * not be seen to be gone, whether Codex said it ended it or went before it answered.
 */
type TerminalEnd = "ended" | "refused" | "running" | "unseen";

/** A command Codex started and has not said is over. */
interface CodexCommand {
  /** The thread that runs it, the session's own or a subagent's: Codex finds a terminal only in its own thread. */
  readonly threadId: string;
  /** The turn that runs it, which a subagent's command can outlive. */
  readonly turnId: string | undefined;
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
  /** Whether Codex has spawned it and not said its first turn started; undefined until Codex says either. */
  isStarting: boolean | undefined;
  /** The stop of that turn under way, if any: why it was not stopped, or nothing once it was. */
  stopping: Promise<string | undefined> | undefined;
}

/** A step Codex started and has not said is over, which has no terminal and so stops only with the turn it runs in. */
interface CodexStep {
  /** The thread of the subagent whose turn that is; undefined for the session's own. */
  readonly agent: string | undefined;
  /** The question last put to the person, whether to stop that turn for it. */
  question: string | undefined;
  /** The stop under way, from that question on: why it was not stopped, or nothing once it was. */
  stopping: Promise<string | undefined> | undefined;
}

/** The end of what a command printed, and how much it printed in all. */
interface CommandOutput {
  tail: string;
  totalBytes: number;
}

export type { CodexAgent, CodexCommand, CodexStep, CommandOutput, TerminalEnd };
