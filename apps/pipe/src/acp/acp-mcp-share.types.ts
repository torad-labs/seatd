/*
 * What the person's MCP share says of one server, and the share as a whole (`acp-mcp-share.policy.ts`).
 */

interface ServerShare {
  /** The server is kept from the agent altogether. */
  readonly isOff: boolean;
  /** Route an external Streamable HTTP server through the bridge, so its own headers never reach the agent. */
  readonly isHttpBridged?: boolean;
}

interface McpShare {
  readonly servers: ReadonlyMap<string, Partial<ServerShare>>;
}

export type { McpShare, ServerShare };
