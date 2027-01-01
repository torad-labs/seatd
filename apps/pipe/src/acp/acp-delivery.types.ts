import type { AcpMcpServer } from "./acp-mcp-transport.types.ts";

/*
 * The edges through which a session delivers what Claude Desktop gives it to its agent:
 * where the model ids come from, and where `agy` reads its MCP servers.
 */

/** Where the agent reads its MCP servers from. */
interface McpRegistration {
  /** Makes `servers` the session's whole registration. Throws when it cannot be written. */
  write(servers: readonly AcpMcpServer[]): void;
}

export type { McpRegistration };
