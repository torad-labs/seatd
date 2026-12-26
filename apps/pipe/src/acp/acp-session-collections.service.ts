import { createOpenCards } from "./acp-card-close.service.ts";
import { createPlaceGrants } from "./acp-place-grants.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/** The per-session sets and maps the state starts empty. */
function createSessionCollections(): Pick<
  AcpSessionState,
  | "pendingPermissions"
  | "waitingAsks"
  | "approvedSessionPlaces"
  | "pendingMcpCalls"
  | "sdkManifests"
  | "relayedListings"
  | "relayedInitializes"
  | "places"
  | "serversOff"
> {
  return {
    pendingPermissions: createOpenCards(),
    waitingAsks: new Set(),
    approvedSessionPlaces: createPlaceGrants(),
    pendingMcpCalls: new Map(),
    sdkManifests: new Map(),
    relayedListings: new Map(),
    relayedInitializes: new Map(),
    places: {},
    serversOff: new Set(),
  };
}

export { createSessionCollections };
