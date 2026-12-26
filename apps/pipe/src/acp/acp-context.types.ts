/*
 * What `seatd-pipe --agy` knows of `agy`'s context, kept apart from a turn's spend: the size `agy` reports now, the
 * baseline its conversation started from, and the files and catalog the breakdown of `get_context_usage` estimates.
 */

/** One tool `agy` catalogued for a server: `~/.gemini/antigravity-cli/mcp/<server>/<tool>.json`. */
interface AgyCatalogTool {
  readonly name: string;
  readonly description?: string | undefined;
  readonly bytes: number;
}

/** A server's folder in `agy`'s MCP catalog, shared by every `agy` process on the machine. */
interface AgyCatalogServer {
  readonly name: string;
  /** When `agy` last wrote the folder or a file in it, which it does as it connects the server. */
  readonly writtenAtMs: number;
  readonly tools: readonly AgyCatalogTool[];
}

/**
 * The head of `agy`'s transcript: the tokens of the conversation's first model call (`input_tokens +
 * cache_read_tokens` of its first `PLANNER_RESPONSE`) and the length of the first input it recorded, which `agy` cuts
 * at about 4,118 characters.
 */
interface AgyTranscriptHead {
  readonly firstCallTokens: number;
  readonly firstInputChars: number | undefined;
}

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

/** Each `agy` conversation's measured baseline, kept beside the session map and keyed by its conversation id. */
interface ContextBaselineStore {
  read(agySessionId: string): Promise<number | undefined>;
  write(agySessionId: string, tokens: number): Promise<void>;
}

interface AcpContextState {
  /**
   * `agy`'s context size now, of the conversation it was read in: its latest `usage_update.used`, or a transcript
   * planner step. Never a turn's spend, and never another conversation's, as after `agy` died and a new one opened.
   */
  contextUsed: { readonly agySessionId: string; readonly tokens: number } | undefined;
  /** What `agy` sent before any message in this conversation: its system prompt, tools, rules and skills. */
  baseline: { readonly agySessionId: string; readonly tokens: number } | undefined;
  /** The length of the first prompt the bridge sent in a conversation it opened itself. */
  firstPrompt: { readonly agySessionId: string; readonly chars: number } | undefined;
  /** Claude's memory files appended to `agy`'s system prompt, read once before `agy` first opens. */
  claudeMemory: readonly MemoryFileText[] | undefined;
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

export type {
  AcpContextState,
  AgyCatalogServer,
  AgyCatalogTool,
  AgyTranscriptHead,
  ContextBaselineStore,
  ContextMcpTool,
  ContextUsageInput,
  MemoryFileText,
  MemoryFileType,
  TaskPrinted,
};
