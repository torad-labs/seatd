/*
 * Claude Code's settings hooks as `seatd-pipe --claude-hook` reads and runs them for an `agy` chat: the events it maps
 * AGY's hooks onto, the command hooks a settings file names, and how one command ended.
 */

/** The Claude Code hook events a settings file may name and this reads. */
type HookEvent =
  | "SessionStart"
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PostToolUse"
  | `PostToolUse${"Failure"}`
  | "Stop"
  | "SessionEnd";

/** One `{"type":"command"}` hook: the shell command Claude Code would run, and how long it may take. */
interface HookCommand {
  readonly command: string;
  readonly timeoutMs: number;
  /** `async: true`: run in the background; its output decides nothing and nothing waits for it. */
  readonly isAsync: boolean;
}

/** One matcher group of an event: its matcher (absent, empty or `*` match everything) and its commands. */
interface HookGroup {
  readonly matcher: string | undefined;
  readonly commands: readonly HookCommand[];
}

/** Every source's groups for each event, in the order the sources were read. */
type HookTable = Readonly<Partial<Record<HookEvent, readonly HookGroup[]>>>;

/** How one hook command ended: its exit code (none when it never started or was killed at its timeout) and output. */
interface HookRunOutcome {
  readonly exitCode: number | undefined;
  readonly stdout: string;
  readonly stderr: string;
  readonly isTimedOut: boolean;
}

export type { HookCommand, HookEvent, HookGroup, HookRunOutcome, HookTable };
