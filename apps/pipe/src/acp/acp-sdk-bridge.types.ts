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
  /** Description for the brief alone. A disconnected route cannot authorize a tool call. */
  externalDescriptionOf?(target: RemoteMcpServer): SdkMcpManifest | undefined;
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
 * Outcome of approving a `tools/call`: `true` for a server Desktop does not serve; for one it does, the tool-use id
 * Desktop knows the call by (forwarded in `params._meta["claudecode/toolUseId"]`) and the arguments Desktop put in place
 * of the caller's, if any; or the words of a refusal.
 */
type CallApproval =
  | true
  | { readonly approved: true; readonly toolUseId: string; readonly input?: JsonRecord | undefined }
  | string;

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
  observeAppCall?(
    name: string,
    rpc: JsonRecord,
    options?: { target: RemoteMcpServer },
  ): ((reply: JsonRecord) => void) | undefined;
  /** Aborting the caller's `signal` says that it hung up: nobody waits for the answer. */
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
