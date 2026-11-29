/*
 * The share of `agy`'s tool budget each MCP server gets (`acp-mcp-share.policy.ts`, `agy-mcp-share.json`).
 */

interface ServerShare {
  /** Every tool when `"*"`, else the tool names declared to `agy` as themselves. */
  readonly eager: "*" | readonly string[];
  /** Kept from `agy` altogether; its guide says so. */
  readonly isOff: boolean;
  /** The most bytes one declared tool may take. */
  readonly toolBytes: number;
  /** When to prefer the server, for the system-prompt guide and its `instructions.md`. */
  readonly guide: string | undefined;
}

interface McpShare {
  /** The name of each bridged server's tool that reaches its undeclared tools. */
  readonly dispatcher: string;
  readonly toolBytes: number;
  readonly servers: ReadonlyMap<string, Partial<ServerShare>>;
}

export type { McpShare, ServerShare };
