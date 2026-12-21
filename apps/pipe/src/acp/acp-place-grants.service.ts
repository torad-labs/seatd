/*
 * The approvals a person gave on `agy`'s permission cards for a Desktop session launch, each waiting for the MCP call
 * it was given for. A grant is the card's own tool-use id, which the bridge names to Desktop when it forwards that
 * call (`acp-mcp-bridge.adapter.ts`), so one grant funds one call: a call takes the oldest unused grant for its exact
 * arguments, which leaves a second approved launch with the same arguments its own; a grant whose call ended without
 * reaching the bridge is retired with that call; and the session drops them all when the turn, the permission mode,
 * the launch rules or the model changes.
 */

interface PlaceGrant {
  /** The exact arguments the card showed (`permissionInputKey`). */
  readonly placeKey: string;
  /** The `tool_use_id` Desktop stored the person's approval under. */
  readonly toolUseId: string;
  /** `agy`'s id for the call the card asked about. */
  readonly callId: string;
}

interface PlaceGrants {
  bank(grant: PlaceGrant): void;
  /** Takes the oldest unused grant for exactly these arguments: its tool-use id, or undefined when there is none. */
  take(placeKey: string): string | undefined;
  /** `agy`'s call `callId` ended: a grant it never used is retired with it. */
  retireCall(callId: string): void;
  clear(): void;
}

/** A session's grants, empty. */
function createPlaceGrants(): PlaceGrants {
  let grants: readonly PlaceGrant[] = [];
  return {
    bank: (grant: PlaceGrant): void => {
      grants = [...grants, grant];
    },
    take: (placeKey: string): string | undefined => {
      const taken = grants.find((grant) => grant.placeKey === placeKey);
      if (taken === undefined) {
        return undefined;
      }
      grants = grants.filter((grant) => grant !== taken);
      return taken.toolUseId;
    },
    retireCall: (callId: string): void => {
      grants = grants.filter((grant) => grant.callId !== callId);
    },
    clear: (): void => {
      grants = [];
    },
  };
}

export type { PlaceGrants };
export { createPlaceGrants };
