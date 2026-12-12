import type { JsonRecord } from "./acp-json.types.ts";
import type { TrackedTaskMeta } from "./acp-task.types.ts";

/*
 * Shapes for ACP tool cards and subagent transcript watchers, shared between the session and watcher ports.
 */

interface ToolCard {
  readonly name: string;
  readonly input: JsonRecord;
  readonly title: string;
  readonly trackedTask: TrackedTaskMeta | undefined;
  /** Canonical or wire MCP server name when this tool card represents an MCP tool call. */
  readonly mcpServerName?: string | undefined;
  /** Subagent conversation(s) targeted by `manage_subagents` `kill` / `kill_all`, completed when the call finishes. */
  readonly subagentKillTarget?: readonly string[] | "all" | undefined;
}

interface SubagentStepEvent {
  readonly summary: string;
  readonly toolCards: readonly ToolCard[];
}

interface SubagentWatcher {
  bindConversationId(conversationId: string | undefined): void;
  stop(): void;
}

interface SubagentWatchPort {
  watch(options: {
    readonly taskId: string;
    readonly prompt: string;
    readonly parentSessionId: string;
    /** The session's MCP servers now, which tell a direct `mcp_<server>_<tool>` call's server from its tool. */
    mcpServerNames(): readonly string[];
    /**
     * True when the conversation may hold subagents this process never saw spawn, finished before any scan named
     * them, or still running from a replaced connection. Their transcripts are indistinguishable from this spawn's by
     * prompt, so nothing is drawn from a match: only the conversation `agy` names for the spawn
     * (`bindConversationId`) is followed.
     */
    readonly canHoldUnseenSiblings?: boolean;
    isConversationClaimed?(conversationId: string): boolean;
    onConversationId?(conversationId: string): void;
    onDiscoveryTimeout?(): void;
    onStep(event: SubagentStepEvent): void;
  }): SubagentWatcher;
}

export type { SubagentStepEvent, SubagentWatcher, SubagentWatchPort, ToolCard };
