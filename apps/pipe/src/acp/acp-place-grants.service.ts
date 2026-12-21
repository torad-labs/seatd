/*
 * The approvals a person gave on `agy`'s permission cards for a Desktop session launch, each waiting for the MCP call
 * it was given for. A grant is the card's own tool-use id, which the bridge names to Desktop when it forwards that
 * call (`acp-mcp-bridge.adapter.ts`), so a grant must reach the call it was given for and no other. An MCP call does
 * not say which of `agy`'s calls made it, so the arguments are all that ties the two together, and a grant is used
 * only where they leave no doubt:
 * - one call is granted once: a second approval for the same call, or one that lands after the call ended, banks
 *   nothing;
 * - a launch takes the grant for its exact arguments only when it is the one grant waiting for them: two waiting for
 *   the same arguments cannot be told apart, so both are dropped and each launch asks Desktop again;
 * - a grant whose call ended without reaching the bridge is retired with that call;
 * - a change of the permission mode, the launch rules or the model drops every grant waiting, and still remembers
 *   which calls were granted or ended: a card left open across the change banks nothing for such a call;
 * - the turn's end withdraws every card, so only then are the calls forgotten with the grants.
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
  /** Banks the approval of `agy`'s call, unless that call was granted before or has ended. */
  bank(grant: PlaceGrant): void;
  /** The tool-use id of the one grant waiting for exactly these arguments; several waiting are dropped unused. */
  take(placeKey: string): string | undefined;
  /** `agy`'s call `callId` ended: a grant it never used is retired with it, and it is granted nothing later. */
  retireCall(callId: string): void;
  /** A change inside the turn: no grant waits any more, and the calls granted or ended stay closed. */
  drop(): void;
  /** The turn ended, its cards withdrawn with it: no grant waits, and no call is remembered. */
  clear(): void;
}

/** A session's grants, empty. */
function createPlaceGrants(): PlaceGrants {
  let waiting: readonly PlaceGrant[] = [];
  /** The calls that can be granted nothing more: each was granted once, or ended. */
  const closedCalls = new Set<string>();
  return {
    bank: (grant: PlaceGrant): void => {
      if (closedCalls.has(grant.callId)) {
        return;
      }
      closedCalls.add(grant.callId);
      waiting = [...waiting, grant];
    },
    take: (placeKey: string): string | undefined => {
      const matching = waiting.filter((grant) => grant.placeKey === placeKey);
      waiting = waiting.filter((grant) => grant.placeKey !== placeKey);
      const [only] = matching;
      if (matching.length !== 1 || only === undefined) {
        return undefined;
      }
      return only.toolUseId;
    },
    retireCall: (callId: string): void => {
      closedCalls.add(callId);
      waiting = waiting.filter((grant) => grant.callId !== callId);
    },
    drop: (): void => {
      waiting = [];
    },
    clear: (): void => {
      waiting = [];
      closedCalls.clear();
    },
  };
}

export type { PlaceGrants };
export { createPlaceGrants };
