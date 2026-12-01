import type { ParsedMcpServers, RemoteMcpServer } from "./acp.types.ts";
import { shareOfServer } from "./acp-mcp-share.policy.ts";
import type { McpShare } from "./acp-mcp-share.types.ts";
import type { OwnMcpServer } from "./acp-mcp-status.types.ts";

const EXTERNAL_ROUTE_PARAM = "external-route";

interface ExternalHttpBinding {
  readonly id: string;
  readonly target: RemoteMcpServer;
}

type ExternalHttpRoutes = ReadonlyMap<string, ExternalHttpBinding>;

function isHttpTarget(raw: string): boolean {
  if (!URL.canParse(raw)) {
    return false;
  }
  const url = new URL(raw);
  return (
    (url.protocol === "http:" || url.protocol === "https:") && url.username === "" && url.password === ""
  );
}

/** Only explicitly opted-in HTTP transports are proxied. Native names are owned by agy. */
function externalHttpTargetsOf(
  parsed: ParsedMcpServers,
  share: McpShare | undefined,
  native: readonly OwnMcpServer[],
): ReadonlyMap<string, RemoteMcpServer> {
  const targets = new Map<string, RemoteMcpServer>();
  if (share === undefined) {
    return targets;
  }
  const unavailable = new Set([...native.map(({ name }) => name), ...parsed.sdkNames]);
  for (const server of parsed.external) {
    const policy = shareOfServer(share, server.name);
    if (
      !policy.isOff &&
      policy.isHttpBridged === true &&
      "type" in server &&
      server.type === "http" &&
      isHttpTarget(server.url) &&
      !unavailable.has(server.name)
    ) {
      targets.set(server.name, server);
    }
  }
  return targets;
}

/** A changed destination gets a different ACP URL so agy cannot reuse the prior connection. */
function bindExternalHttpTargets(
  targets: ReadonlyMap<string, RemoteMcpServer>,
  current: ExternalHttpRoutes | undefined,
  uuid: () => string,
): ExternalHttpRoutes {
  const next = new Map<string, ExternalHttpBinding>();
  for (const [name, target] of targets) {
    const previous = current?.get(name);
    if (previous !== undefined && JSON.stringify(previous.target) === JSON.stringify(target)) {
      next.set(name, previous);
    } else {
      // The proxy keys sessions by target identity; a new route always owns a fresh key.
      next.set(name, { id: uuid(), target: { ...target } });
    }
  }
  return next;
}

function externalHttpTargetAt(
  routes: ExternalHttpRoutes | undefined,
  serverName: string,
  routeId: string,
): RemoteMcpServer | undefined {
  const binding = routes?.get(serverName);
  if (binding?.id === routeId) {
    return binding.target;
  }
  return undefined;
}

export type { ExternalHttpRoutes };
export { bindExternalHttpTargets, EXTERNAL_ROUTE_PARAM, externalHttpTargetAt, externalHttpTargetsOf };
