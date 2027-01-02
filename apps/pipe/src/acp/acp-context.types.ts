/*
 * What `seatd-pipe --agy` knows of `agy`'s context, kept apart from a turn's spend: the size `agy` reports now, the
 * baseline its conversation started from, and the files and catalog the breakdown of `get_context_usage` estimates.
 */

/** Claude Code's names for where a memory file comes from. */
type MemoryFileType = "User" | "Project" | "Local";

interface MemoryFileText {
  readonly path: string;
  readonly type: MemoryFileType;
  readonly text: string;
}

/** The end of what a task printed, and how much it printed in all. */
interface TaskPrinted {
  readonly tail: string;
  readonly bytes: number;
}

interface ContextMcpTool {
  readonly serverName: string;
  readonly name: string;
  readonly bytes: number;
}

interface ContextUsageInput {
  readonly contextUsed: number | undefined;
  readonly window: number;
  /** Where `agy` compacts on its own; none for an agent that is not known to. */
  readonly compactAt: number | undefined;
  readonly model: string;
  readonly baseline: number | undefined;
  readonly mcpTools: readonly ContextMcpTool[];
  /** The rule files `agy` loads itself (`AGENTS.md`, `GEMINI.md`). */
  readonly ruleFiles: readonly MemoryFileText[];
  /** Claude's memory files the bridge appended to `agy`'s system prompt. */
  readonly appendedFiles: readonly MemoryFileText[];
  /** `agy`'s commands and skills, of which only the name and description are loaded. */
  readonly skills: readonly { readonly name: string; readonly description: string }[];
}

export type { ContextMcpTool, ContextUsageInput, MemoryFileText, MemoryFileType, TaskPrinted };
