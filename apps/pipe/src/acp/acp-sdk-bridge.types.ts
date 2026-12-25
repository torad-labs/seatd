import type { JsonRecord } from "./acp-json.types.ts";
import type { McpShare } from "./acp-mcp-share.types.ts";
import type { RemoteMcpServer } from "./acp-mcp-transport.types.ts";

/*
 * The loopback bridge that answers the agent for Claude Desktop's SDK MCP servers
 * (`acp-mcp-bridge.adapter.ts`): what Desktop said of a server ahead of time, what a session asks of the bridge, and
 * the handle it gets back.
 */

interface SdkMcpManifest {
  readonly initializeResult: JsonRecord | undefined;
  readonly toolsListResult: JsonRecord | undefined;
}

interface SdkBridgeHandle {
  readonly urlPrefix: string;
  readonly token: string;
  resetSessions?(): void;
  retainExternalHttp?(targets: ReadonlySet<RemoteMcpServer>): void;
  /** The tools served to agy by this particular loopback route, not the shared on-disk catalog. */
  readExternalResource?(target: RemoteMcpServer, message: JsonRecord): Promise<JsonRecord | undefined>;
  listedExternalToolsOf?(target: RemoteMcpServer): JsonRecord | undefined;
  /** What an external server answered `initialize` on this particular loopback route. */
  initializedExternalOf?(target: RemoteMcpServer): JsonRecord | undefined;
  close(): void;
}

/** The agent's side of a message: the MCP session it was sent in, and a signal aborted when the agent hangs up. */
interface SdkCaller {
  readonly session: string | undefined;
  readonly signal: AbortSignal;
}

type SdkMessageForwarder = (
  serverName: string,
  message: JsonRecord,
  caller?: SdkCaller,
) => Promise<JsonRecord | undefined>;

/**
 * Outcome of approving a Desktop SDK `tools/call`: `true` when no card ran, `{ approved: true, toolUseId }` when a
 * Desktop permission card approved this exact call (forwarded in `params._meta["claudecode/toolUseId"]`), or a refusal
 * reason string.
 */
type CallApproval = true | { readonly approved: true; readonly toolUseId: string } | string;

/** A `tools/list` result as `agy` was given it, and whether `agy` asked for it by the cursor of an earlier page. */
interface ListedPage {
  readonly page: JsonRecord;
  readonly hasCursor: boolean;
}

interface SdkBridgeOptions {
  readonly hostSessionId?: string | undefined;
  approveCall?(
    serverName: string,
    message: JsonRecord,
    options: { signal: AbortSignal },
  ): Promise<CallApproval>;
  /** Whether the named server is one of this session's Desktop SDK servers, with a manifest Desktop entrusted us. */
  isIntendedServer?(serverName: string): boolean;
  /**
   * Asked once after Desktop refuses a call as unapproved: presents the call's own card and resolves with the card's
   * approval (`toolUseId`) once the person approves it, so the bridge may retry the call once. Not called for calls
   * that ran approved.
   */
  onApprovalRefusal?(
    serverName: string,
    message: JsonRecord,
    options: { signal: AbortSignal },
  ): Promise<CallApproval>;
  observeAppCall?(
    name: string,
    rpc: JsonRecord,
    options?: { target: RemoteMcpServer },
  ): ((reply: JsonRecord) => void) | undefined;
  readonly forward: SdkMessageForwarder;
  externalHttpOf?(serverName: string, routeId: string): RemoteMcpServer | undefined;
  manifestOf?(serverName: string): SdkMcpManifest | undefined;
  readonly share?: McpShare | undefined;
  /**
   * Rewrites what a server says of itself before the agent is answered (the Codex translator's,
   * `codex/codex-mcp-reshape.policy.ts`); with none every reply reaches the agent whole.
   */
  readonly reshape?:
    | {
        initialize(serverName: string, initializeResult: JsonRecord): JsonRecord;
        toolsList(serverName: string, toolsListResult: JsonRecord): JsonRecord;
      }
    | undefined;
  /** `agy` was answered a relayed server's `initialize`, given `initializeResult`. */
  onInitialized?(serverName: string, initializeResult: JsonRecord): void;
  /** `agy` listed a page of a relayed server's tools on the loopback, given `page`: it is connecting that server. */
  onToolsListed?(serverName: string, listed: ListedPage): void;
  readonly log?: ((line: string) => void) | undefined;
}

export type {
  CallApproval,
  ListedPage,
  SdkBridgeHandle,
  SdkBridgeOptions,
  SdkCaller,
  SdkMcpManifest,
  SdkMessageForwarder,
};
