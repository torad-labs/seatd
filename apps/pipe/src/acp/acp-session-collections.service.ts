import { createOpenCards } from "./acp-card-close.service.ts";
import { createPlaceGrants } from "./acp-place-grants.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/** The per-session sets and maps the state starts empty. */
function createSessionCollections(): Pick<
  AcpSessionState,
  | "pendingPermissions"
  | "approvedSessionPlaces"
  | "pendingMcpCalls"
  | "sdkManifests"
  | "relayedListings"
  | "shownCalls"
  | "relayedInitializes"
> {
  return {
    pendingPermissions: createOpenCards(),
    approvedSessionPlaces: createPlaceGrants(),
    pendingMcpCalls: new Map(),
    sdkManifests: new Map(),
    relayedListings: new Map(),
    shownCalls: new Set(),
    relayedInitializes: new Map(),
  };
}

export { createSessionCollections };
