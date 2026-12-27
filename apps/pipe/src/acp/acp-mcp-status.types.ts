/*
 * What a Desktop session's Connectors are told of its MCP servers (`mcp_status`, `system init`'s `mcp_servers`):
 * each server's row in Claude Code's shape, `agy`'s own configured servers, and when each server was handed to the
 * running `agy` process, against which its catalog folder says whether `agy` connected it.
 */

type McpServerStatus = "connected" | "failed" | "pending" | "disabled";

/** The transport only: a row never carries a command, url, env value or header. */
type McpTransport = "sdk" | "stdio" | "http" | "sse";

interface McpToolSummary {
  readonly resourceUri?: string | undefined;
  readonly name: string;
  readonly description?: string | undefined;
}

interface AppliedMcpServer {
  readonly name: string;
  readonly status: McpServerStatus;
  /** `dynamic` for a server Desktop handed over, as Claude Code reports those; `user` for one of `agy`'s own. */
  readonly scope?: "dynamic" | "user" | undefined;
  readonly transport?: McpTransport | undefined;
  readonly tools?: readonly McpToolSummary[] | undefined;
  readonly serverInfo?: { readonly name: string; readonly version: string } | undefined;
  readonly error?: string | undefined;
}

/** A server in `agy`'s own MCP config, which `agy` loads itself: its name and transport, and whether it is off. */
interface OwnMcpServer {
  readonly name: string;
  readonly transport: McpTransport;
  readonly isDisabled: boolean;
}

/**
 * When a server was handed to the running `agy` process (`since`), and when `agy` is done connecting it
 * (`settledAt`): a grace after the turn whose start connects it began.
 */
interface McpWatch {
  /** A tool opened and finished successfully under this exact watch. */
  readonly confirmedHere?: (() => boolean) | undefined;
  /** A native reconnect cannot borrow evidence from a previous process or relay. */
  readonly isNativeReconnect?: boolean;
  readonly since: number;
  readonly settledAt: number;
}

export type { AppliedMcpServer, McpServerStatus, McpToolSummary, McpTransport, McpWatch, OwnMcpServer };
