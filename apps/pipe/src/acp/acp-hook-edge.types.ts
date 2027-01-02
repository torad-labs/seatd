/*
 * The edge through which a `seatd-pipe --agy` session runs Claude Code's settings hooks: the hook table read from the
 * settings sources (`acp-hook-settings.adapter.ts`) and the runner that starts one hook command in a subprocess
 * (`acp-hook-run.adapter.ts`). Kept free of `acp.types.ts` so `acp-session-deps.types.ts` can name it.
 */

/** The Claude Code hook events the bridge can map onto an `agy` session. */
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
  /** The settings gave its `timeout`; otherwise `timeoutMs` is the default. SessionEnd's budget counts only these. */
  readonly hasOwnTimeout: boolean;
  /** `async: true`: run in the background; its output decides nothing and nothing waits for it but shutdown. */
  readonly isAsync: boolean;
}

/** One matcher group of an event: its matcher (absent, empty or `*` match everything) and its commands. */
interface HookGroup {
  readonly matcher: string | undefined;
  readonly commands: readonly HookCommand[];
}

/** Every source's groups for each event, in the order the sources were read. */
type HookTable = Readonly<Partial<Record<HookEvent, readonly HookGroup[]>>>;

interface HookRunInput {
  readonly command: string;
  readonly timeoutMs: number;
  /** The event's JSON payload, written to the command's stdin. */
  readonly stdin: string;
  /**
   * What the session adds to the translator's environment for this hook: `CLAUDE_PROJECT_DIR`, SessionStart's
   * exports and, for SessionStart, `CLAUDE_ENV_FILE`. The runner strips credentials from both before merging.
   */
  readonly env: Readonly<Record<string, string>>;
  /** Aborted when the session's end ran out of time: a hook still running is killed, and none starts after. */
  readonly signal?: AbortSignal | undefined;
  /**
   * Aborted once what the hook was told of is over, as a card that closed: a hook still running is told to stop, as
   * Claude Code tells one (SIGTERM to the hook and all it started), and ends by itself.
   */
  readonly until?: AbortSignal | undefined;
}

/** How a hook command ended: its exit code, or none when it could not start or was killed at its timeout. */
interface HookRunOutcome {
  readonly exitCode: number | undefined;
  readonly stdout: string;
  readonly stderr: string;
  readonly isTimedOut: boolean;
}

/** An owner-only `CLAUDE_ENV_FILE` made for one SessionStart. */
interface HookEnvFile {
  readonly path: string;
  /** What the hooks exported there, without any of the translator's credentials (`acp-hook-env.policy.ts`). */
  exports(): Promise<Readonly<Record<string, string>>>;
  remove(): Promise<void>;
}

interface HookRunner {
  run(input: HookRunInput): Promise<HookRunOutcome>;
  /** A new empty `CLAUDE_ENV_FILE`, or none when it could not be made. */
  openEnvFile(): Promise<HookEnvFile | undefined>;
  /** Kills every hook still running and removes every env file still there, synchronously, for a forced exit. */
  stopSync?(): void;
}

/** The hooks a session runs, and the runner that runs them. */
interface SettingsHooks {
  readonly table: HookTable;
  readonly runner: HookRunner;
  /** The Claude transcript a hook is told of as `transcript_path`. */
  transcriptPathOf?(sessionId: string): string | undefined;
  /** `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`: raises the time shutdown gives the hooks still running and SessionEnd. */
  readonly sessionEndOverrideMs?: number | undefined;
}

export type {
  HookCommand,
  HookEnvFile,
  HookEvent,
  HookGroup,
  HookRunInput,
  HookRunner,
  HookRunOutcome,
  HookTable,
  SettingsHooks,
};
