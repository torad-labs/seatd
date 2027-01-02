import type {
  AcpSessionMapping,
  AgyCommand,
  AgyConnection,
  AgyRoster,
  SessionRecord,
  TranscriptStore,
} from "./acp.types.ts";
import type { TurnOutput } from "./acp-interaction-work.types.ts";
import type { McpEvidence } from "./acp-mcp-readback.service.ts";
import type { McpWatch } from "./acp-mcp-status.types.ts";
import type { Handoff } from "./acp-open-handoff.policy.ts";
import type { ExistingTranscript } from "./acp-open-transcript.service.ts";
import type { TurnDrawer } from "./acp-turn.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";
import type { AgySettings } from "./agy-connection.types.ts";

/*
 * What opening an `agy` session takes and leaves (`acp-open.service.ts`): the options of an open, the live session
 * it makes, and what was opened.
 */

interface LiveSession {
  /** While true the durable cursor must stay before the untold model handoff. */
  pendingHistoryAfter?: string | null | undefined;
  readonly connection: AgyConnection;
  readonly agySessionId: string;
  readonly sessionId: string;
  readonly isFreshAgySession: boolean;
  readonly transcript: TranscriptStore;
  readonly drawer: TurnDrawer;
  /** The models `agy` serves, as it last listed them. */
  roster: AgyRoster;
  /** The first turn in a moved session needs the new folder’s instructions and skills. */
  folderReady?: Promise<void> | undefined;
  /** This owner is lost: the changes that waited for its work are made, for the `agy` started next. */
  settleChanges?(): void;
  /** Ask the person again about changes that wait for this owner's work, as `message` joins the wait. */
  remindOfChanges?(message: QueuedUserAction): void;
  /** Chosen for the next process while the current one finishes its work. */
  pendingModel?: string | undefined;
  /** Base for later relative requests until the selected folder becomes the live one. */
  pendingCwd?: string | undefined;
  /** When each MCP server was handed to this `agy` process; `agy`'s own servers are watched from its start. */
  readonly mcpWatches: Map<string, McpWatch>;
  readonly ownMcpWatch: McpWatch;
  /** The peer messages the conversation holds and has not answered: its next reply answers them (`settleAnsweredPeers`). */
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
}

interface OpenSessionOptions {
  /**
   * The Desktop session's id from its start: `--resume`, `--session-id`, or one the bridge minted, as Claude Code mints
   * its own. SessionStart's hooks are told it before `agy` starts, so `agy`'s id stays its own, behind the session map.
   */
  readonly sessionId: string;
  /** What SessionStart's hooks exported, for `agy`'s environment. */
  readonly hookEnv: Readonly<Record<string, string>>;
  /** The servers registered in `agy`'s MCP folder, which it connects with its first turn. */
  readonly mcpFolderServers: readonly string[];
  /** Every server handed to the agent, as Connectors watch them. */
  readonly serverNames: readonly string[];
  readonly mcp: McpEvidence;
  readonly currentModel: string;
  /**
   * The effort the session holds, which the open asks `agy` for; none asks for none, not the launch's either: a level
   * `agy` refused is not asked for again at every reopen.
   */
  readonly currentEffort: string | undefined;
  readonly permissionMode: string;
  readonly resumeSessionId?: string | undefined;
  readonly shouldSkipSystemInit?: boolean | undefined;
  /** Its folders and the servers turned off, as they are now. */
  startSettings(): Pick<AgySettings, "cwd" | "folders" | "serversOff">;
  /** The folder the session works in now: the person can move it while it is open. */
  cwd(): string;
  /** The session's brief as it is now (`acp-brief.policy.ts`). */
  brief(): string | undefined;
  /** The process's `<pid>.json`, written from startup; an opened session records its final session id there. */
  readonly sessionRecord: SessionRecord;
  commands(): readonly AgyCommand[];
  skills?(): readonly string[];
  /** The messages the session still has to give `agy`, by uuid. */
  toGive(): ReadonlySet<string>;
  onConnection(connection: AgyConnection): void;
  /** What the drawer drew in a turn on `connection`, for the session's interaction trace. */
  onTurnOutput?(connection: AgyConnection, output: TurnOutput): void;
}

/** The conversation `agy` opened, and what the open was told of it. */
interface OpenedAgy {
  readonly connection: AgyConnection;
  readonly agySessionId: string;
  readonly isResumed: boolean;
  readonly lastSyncedUuid: string | null | undefined;
  readonly existing: ExistingTranscript | undefined;
  readonly roster: AgyRoster;
  /** The model the session runs, by Desktop's name for it. */
  readonly currentModel: string;
  readonly resumeId: string | undefined;
  /** `agy`'s store was read holding none of a launcher's bridge servers just before this resume. */
  readonly hasCleanStore: boolean;
  readonly sessionOptions: OpenSessionOptions;
  readonly agyStartedAt: number;
}

export type { EffortRefusal, LiveSession, OpenedAcpResult, OpenedAgy, OpenSessionOptions };
