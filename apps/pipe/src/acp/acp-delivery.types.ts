import type { GatewayModels } from "./acp-gateway-models.policy.ts";
import type { AcpMcpServer } from "./acp-mcp-transport.types.ts";

/*
 * The edges through which a session delivers what Claude Desktop gives it to its agent
 * (`acp-delivery.service.ts`): where the model ids come from, and where `agy` reads its MCP servers.
 */

/** A place the agent reads its MCP servers from, in place of being sent them over ACP. */
interface McpRegistration {
  /** Makes `servers` the session's whole registration. Throws when it cannot be written. */
  write(servers: readonly AcpMcpServer[]): void;
}

interface DeliveryEdges {
  /** The model ids Desktop passed the program it started (`availableModels` of `--managed-settings`). */
  readonly desktopModelIds?: readonly string[] | undefined;
  /** The gateway's model ids, asked only when Desktop passed none; the reason when it has none to give. */
  readGatewayModels?(): Promise<GatewayModels>;
  /**
   * `agy`'s MCP folder (`acp-agy-registration.adapter.ts`): with one, the session's servers are registered there
   * and none over ACP; without one (an agent that is not `agy`) they go over ACP.
   */
  readonly agyRegistration?: McpRegistration | undefined;
  /** How long (ms) opening waits for `agy` to connect the servers of its MCP folder (`acp-open-gate.service.ts`). */
  readonly mcpGateMs?: number | undefined;
}

export type { DeliveryEdges, McpRegistration };
