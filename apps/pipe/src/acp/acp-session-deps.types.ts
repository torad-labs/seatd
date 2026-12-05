import type { AgyUnpinOutcome } from "../adapters/agy-state/agy-pinned-servers.sqlite.ts";
import type {
  AgyCatalogServer,
  AgyTranscriptHead,
  ContextBaselineStore,
  MemoryFileText,
} from "./acp-context.types.ts";
import type { SettingsHooks } from "./acp-hook-edge.types.ts";
import type { McpShare } from "./acp-mcp-share.types.ts";
import type { OwnMcpServer } from "./acp-mcp-status.types.ts";
import type { PeerEdges } from "./acp-peer.types.ts";

/*
 * The edges of a `seatd-pipe --acp` session beyond `acp.types.ts`'s `AcpSessionDeps`, which extends this: what the
 * session holds `agy`'s tool budget to, the cancellation edge for a command `agy`
 * runs, and what `get_context_usage` reads of `agy`'s context.
 */

/**
 * What stopping a command did: signalled its group, found it not running, found its launch ambiguous, or could not
 * tell which process runs it, which says nothing of whether it still does.
 */
type CommandStop = "stopped" | "none" | "ambiguous" | "unidentified";

/**
 * The command a `stop_task` names: its task, which is the `run_command` call itself or the task `agy` made of that
 * call when it left the command running, and its command line.
 */
interface CommandStopTarget {
  readonly taskId: string;
  readonly command: string | undefined;
}

/** What a command stop did, and, when its launch was witnessed, every name that launch is known by. */
interface CommandStopResult {
  readonly outcome: CommandStop;
  readonly knownAs?: readonly string[] | undefined;
}

/**
 * What one `agy` connection's own launch witness (`acp-launch-witness.adapter.ts`) does for the commands that
 * connection ran, and only for them: no other connection's calls are seen or stopped through it.
 */
interface ConnectionLaunches {
  /**
   * Stops only through a handle bound to this invocation. Without one, it must not signal or report exit.
   */
  stopCommand(target: CommandStopTarget): Promise<CommandStopResult>;
}

interface OwnedScheduleClock {
  now(): number;
  armAt(at: number, wake: () => void): () => void;
}

interface AcpSessionEdges extends PeerEdges {
  readonly ownedScheduleClock?: OwnedScheduleClock | undefined;
  /** The Claude Code settings hooks the session runs (`acp-hooks.service.ts`); none runs none. */
  readonly hooks?: SettingsHooks | undefined;
  /** The servers the person keeps from the agent or routes through the bridge, read once at start (`--acp-mcp-share`). */
  readonly mcpShare?: McpShare | undefined;
  /** The context size at which the agent compacts on its own (`--acp-compact-at`); none when it is not known to. */
  readonly compactAt?: number | undefined;
  /** Each conversation's measured baseline, so a resumed bridge has it. */
  readonly contextBaselines?: ContextBaselineStore | undefined;
  /** The head of the conversation's own transcript. */
  readAgyTranscriptHead?(agySessionId: string): Promise<AgyTranscriptHead | undefined>;
  /**
   * Takes a dead launcher's bridge servers out of an `agy` conversation's own metadata, before it is resumed
   * (`agy-pinned-servers.sqlite.ts`); whether it now holds none, or why it was left as it was.
   */
  unpinAgyConversation?(agySessionId: string): Promise<AgyUnpinOutcome>;
  /** The catalog folders `agy` wrote for these servers. */
  readAgyCatalog?(
    serverNames: readonly string[],
    options?: { readonly isDescribed: boolean },
  ): Promise<readonly AgyCatalogServer[]>;
  /** The rule files `agy` loads itself for this session's folder. */
  readAgyRuleFiles?(): Promise<readonly MemoryFileText[]>;
  /** The servers in `agy`'s own MCP config (`--acp-own-mcp-config`), read once at start, names and transports only. */
  readonly ownMcpServers?: readonly OwnMcpServer[] | undefined;
  /** Re-reads `agy`'s own MCP config when Desktop refreshes or reconnects servers, names and transports only. */
  readOwnMcpServers?(): Promise<readonly OwnMcpServer[] | undefined>;
  /** Claude's memory files for this session's folder that `agy` does not load itself. */
  readClaudeMemory?(): Promise<readonly MemoryFileText[]>;
  /**
   * Grace window (ms) after a no-tool-call reply step with no tracked drawer tasks before treating an unanswered
   * `session/prompt` as held open by hidden background work (e.g. `send_message` to an existing subagent or timer).
   */
  readonly replySettleMs?: number | undefined;
  /**
   * How long (ms) a message whose request `agy` answered without saying what became of it waits for `agy`'s
   * transcript to show its read, which `agy` can write after the answer (`acp-inbox-cancel.service.ts`).
   */
  readonly readSettleMs?: number | undefined;
  /** Maximum wait (ms) for a forwarded SDK MCP call to Desktop before cancelling and returning a timeout error. */
  readonly mcpCallTimeoutMs?: number | undefined;
  /** Maximum wait (ms) for a cancelling background prompt before detaching a hung `agy` process. */
  readonly cancelTimeoutMs?: number | undefined;
  /** Bounded grace (ms) after open/resume to wait for `available_commands_update` before settling local skill roster. */
  readonly rosterSettleMs?: number | undefined;
}

export type {
  AcpSessionEdges,
  CommandStop,
  CommandStopResult,
  CommandStopTarget,
  ConnectionLaunches,
  OwnedScheduleClock,
};
