import type { RemoteMcpServer } from "./acp.types.ts";

const EXTERNAL_ROUTE_PARAM = "external-route";

interface ExternalHttpBinding {
  readonly id: string;
  readonly target: RemoteMcpServer;
}

type ExternalHttpRoutes = ReadonlyMap<string, ExternalHttpBinding>;

export type { ExternalHttpRoutes };
export { EXTERNAL_ROUTE_PARAM };
