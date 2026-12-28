import type { AcpSessionMapping } from "./acp.types.ts";
import type { TranscriptOwner } from "./acp-transcript.policy.ts";

/*
 * Shared shapes and edge-port interface for the `agy`-to-Claude transcript mirror service.
 */

interface AgyConversationSummary {
  readonly conversationId: string;
  readonly title: string;
  readonly stepCount: number;
  readonly workspaceUris: string;
}

interface AgyMirrorCursor {
  readonly byteOffset: number;
  readonly lastTitle: string;
  readonly lastSyncedUuid: string | null;
  readonly pendingToolIds: readonly string[];
}

interface AgyChunkRead {
  readonly chunk: string;
  readonly nextByteOffset: number;
}

interface AgyMirrorDeps {
  readonly version: string;
  uuid(): string;
  now?(): string;
  warn?(message: string): void;
  listConversations(): Promise<readonly AgyConversationSummary[]>;
  activeOwnedSessionIds(): Promise<ReadonlySet<string>>;
  targetSessionIds?(): Promise<ReadonlyMap<string, string>>;
  isWorkspaceDir(cwd: string): Promise<boolean>;
  /**
   * The MCP servers `agy` knows, as it names them in a direct `mcp_<server>_<tool>` call: its catalog's folders, since
   * a conversation records none of the servers it was given.
   */
  listMcpServerNames(): Promise<readonly string[]>;
  readAgyTranscriptSize(conversationId: string): Promise<number>;
  readAgyTranscriptChunk(conversationId: string, byteOffset: number): Promise<AgyChunkRead | undefined>;
  readMirrorCursor(conversationId: string): Promise<AgyMirrorCursor | undefined>;
  writeMirrorCursor(conversationId: string, cursor: AgyMirrorCursor): Promise<void>;
  readClaudeTranscript(
    cwd: string,
    sessionId: string,
    options?: { readonly tailBytes?: number },
  ): Promise<string | undefined>;
  appendClaudeLines(
    target: { readonly cwd: string; readonly sessionId: string },
    lines: readonly string[],
  ): Promise<void>;
  /** A Desktop session's map as its bridge left it: the conversation it holds and its hand-over cursor. */
  readSessionMap(sessionId: string): Promise<AcpSessionMapping | undefined>;
  writeSessionMap(sessionId: string, mapping: AcpSessionMapping): Promise<void>;
}

/** What translating one chunk of `agy`'s transcript starts from (`agy-mirror.policy.ts`). */
interface MirrorChunkOptions {
  readonly owner: TranscriptOwner;
  readonly initialParentUuid: string | null;
  readonly minStepTimestampMs: number | undefined;
  readonly initialPendingToolIds: readonly string[];
  readonly prefix?: string;
  readonly now?: (() => string) | undefined;
  /** The MCP servers `agy` knows, which tell a direct `mcp_<server>_<tool>` call's server from its tool. */
  readonly mcpServerNames: readonly string[];
  uuid(): string;
}

interface MirrorChunkResult {
  readonly lines: readonly string[];
  readonly lastUuid: string | null;
  readonly pendingToolIds: readonly string[];
}

interface AgyMirrorStats {
  readonly scanned: number;
  readonly mirrored: number;
  readonly appendedLines: number;
  readonly skippedActive: number;
  /**
   * Conversations of a Desktop session whose own transcript is not in the folder of `agy`'s workspace: left as they
   * are, to that session.
   */
  readonly skippedElsewhere: number;
}

export type {
  AgyChunkRead,
  AgyConversationSummary,
  AgyMirrorCursor,
  AgyMirrorDeps,
  AgyMirrorStats,
  MirrorChunkOptions,
  MirrorChunkResult,
};
