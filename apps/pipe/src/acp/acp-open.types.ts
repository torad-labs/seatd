import type {
  AcpConnection,
  AcpMcpServer,
  AcpSessionMapping,
  AgyCommand,
  AgyRoster,
  JsonRecord,
  SessionRecord,
  TranscriptStore,
} from "./acp.types.ts";
import type { AgentTraits } from "./acp-control.policy.ts";
import type { TurnOutput } from "./acp-interaction-work.types.ts";
import type { McpEvidence } from "./acp-mcp-readback.service.ts";
import type { McpWatch } from "./acp-mcp-status.types.ts";
import type { Handoff } from "./acp-open-handoff.policy.ts";
import type { ExistingTranscript } from "./acp-open-transcript.service.ts";
import type { TurnDrawer } from "./acp-turn.service.ts";

/*
 * What opening an `agy` session takes and leaves (`acp-open.service.ts`): the options of an open, the live session
 * it makes, and what its handshake left for the steps that follow.
 */

interface LiveSession extends AgentTraits {
  readonly connection: AcpConnection;
  readonly acpSessionId: string;
  readonly sessionId: string;
  readonly isFreshAgySession: boolean;
  readonly hasNativeSystemPromptAppend: boolean;
  readonly transcript: TranscriptStore;
  readonly drawer: TurnDrawer;
  readonly roster: AgyRoster;
  /** When each MCP server was handed to this `agy` process; `agy`'s own servers are watched from its start. */
  readonly mcpWatches: Map<string, McpWatch>;
  readonly ownMcpWatch: McpWatch;
  /** The brief this `agy` process holds, so it is given again only when it changes. */
  readonly brief: { sent: string | undefined };
  /** The length of the notice that opened this process's first turn; none when no notice was sent. */
  readonly noticeChars: number | undefined;
  /** The peer messages the conversation has read and not answered: its next reply answers them (`settlePeerHandoff`). */
  readonly unansweredPeers: Set<string>;
}

/** What `agy` said when it would not run at a level, and the level it refused. */
interface EffortRefusal {
  readonly effort: string;
  readonly message: string;
}

interface OpenedAcpResult {
  readonly live: LiveSession | undefined;
  readonly currentModel: string;
  readonly pendingHandoff: Handoff | undefined;
  /** What the session map is to hold once the open is adopted; none when no agent was adopted. */
  readonly sessionMapEntry?:
    | Pick<AcpSessionMapping, "agySessionId" | "lastSyncedUuid" | "hasPinnedServers">
    | undefined;
  readonly unusableReason: string | undefined;
  /** What `agy` said when it opened but refused the effort asked for; it runs at the level it has. */
  readonly effortRefusal?: EffortRefusal | undefined;
}

interface OpenSessionOptions {
  /**
   * The Desktop session's id from its start: `--resume`, `--session-id`, or one the bridge minted, as Claude Code mints
   * its own. SessionStart's hooks are told it before `agy` starts, so `agy`'s id stays its own, behind the session map.
   */
  readonly sessionId: string;
  /** What SessionStart's hooks exported, for `agy`'s environment. */
  readonly hookEnv: Readonly<Record<string, string>>;
  /** The servers that go to the agent over ACP; none of them when it reads them from its MCP folder. */
  readonly acpServers: readonly AcpMcpServer[];
  /** The servers registered in `agy`'s MCP folder, which it connects at its first prompt. */
  readonly mcpFolderServers: readonly string[];
  /** Every server handed to the agent, by either road, as Connectors watch them. */
  readonly serverNames: readonly string[];
  readonly mcp: McpEvidence;
  readonly currentModel: string;
  /**
   * The effort the session holds, which the open asks `agy` for; none asks for none, not the launch's either: a level
   * `agy` refused is not asked for again at every reopen.
   */
  readonly currentEffort: string | undefined;
  /**
   * Called the moment `agy` answers the effort request, before the open awaits anything else, so a session closed
   * during the rest of the open still answers the change with `agy`'s own words.
   */
  readonly onEffortRefused?: ((refusal: EffortRefusal) => void) | undefined;
  readonly permissionMode: string;
  readonly resumeSessionId?: string | undefined;
  readonly shouldSkipSystemInit?: boolean | undefined;
  /** The session's brief as it is now (`acp-brief.policy.ts`). */
  brief(): string | undefined;
  /** The process's `<pid>.json`, written from startup; an opened session records its final session id there. */
  readonly sessionRecord: SessionRecord;
  commands(acpSessionId: string): readonly AgyCommand[];
  skills?(): readonly string[];
  onConnection(connection: AcpConnection): void;
  /** What the drawer drew in a turn on `connection`, for the session's interaction trace. */
  onTurnOutput?(connection: AcpConnection, output: TurnOutput): void;
}

/** What the handshake left: the session `agy` opened and what the open was told of it. */
interface Handshaken {
  readonly connection: AcpConnection;
  readonly acpSessionId: string;
  readonly isResumed: boolean;
  readonly hasNativeSystemPromptAppend: boolean;
  /** The brief the handshake gave `agy`. */
  readonly sentBrief: string | undefined;
  readonly lastSyncedUuid: string | null | undefined;
  readonly existing: ExistingTranscript | undefined;
  readonly openResult: JsonRecord;
  readonly traits: AgentTraits;
  readonly resumeId: string | undefined;
  /** `agy`'s store was read holding none of a launcher's bridge servers just before this resume. */
  readonly hasCleanStore: boolean;
  readonly sessionOptions: OpenSessionOptions;
  readonly opened: { readonly agyStartedAt: number; readonly since: number };
}

export type { EffortRefusal, Handshaken, LiveSession, OpenedAcpResult, OpenSessionOptions };
