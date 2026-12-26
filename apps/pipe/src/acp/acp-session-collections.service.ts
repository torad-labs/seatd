import { createOpenCards } from "./acp-card-close.service.ts";
import { createDesktopGrants } from "./acp-desktop-grants.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/** The per-session sets and maps the state starts empty. */
function createSessionCollections(): Pick<
  AcpSessionState,
  | "pendingPermissions"
  | "waitingAsks"
  | "desktopGrants"
  | "desktopHooks"
  | "pendingHookCalls"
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
    desktopGrants: createDesktopGrants(),
    desktopHooks: [],
    pendingHookCalls: new Map(),
    pendingMcpCalls: new Map(),
    sdkManifests: new Map(),
    relayedListings: new Map(),
    relayedInitializes: new Map(),
    places: {},
    serversOff: new Set(),
  };
}

export { createSessionCollections };
