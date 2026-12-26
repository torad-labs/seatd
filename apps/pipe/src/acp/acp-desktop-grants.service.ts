import type { JsonRecord } from "./acp.types.ts";
import { permissionInputKey } from "./acp-card-decision.policy.ts";

/*
 * The leave `agy` was given for its calls of Desktop's own tools, each waiting for the MCP call it was given for. A
 * grant is the tool-use id Desktop's hook and card knew the call by, which the bridge names to Desktop when it forwards
 * that call (`acp-mcp-bridge.adapter.ts`), so a grant must reach the call it was given for and no other. An MCP call
 * does not say which of `agy`'s calls made it, so the tool and its arguments are all that ties the two together, and a
 * grant is used only where they leave no doubt:
 * - one call is granted once: a second approval for the same call, or one that lands after the call ended, banks
 *   nothing;
 * - an MCP call takes the grant for its exact arguments only when it is the one grant waiting for them: two waiting for
 *   the same arguments cannot be told apart, so both are dropped and Desktop is asked about each call again;
 * - a grant whose call ended without reaching the bridge is retired with that call; `agy` tells no end of a subagent's
 *   call, so a grant of one is retired once the subagent goes on to its next step, or ends;
 * - a change of the permission mode, the launch rules or the model drops every grant waiting, and still remembers
 *   which calls were granted or ended: a card left open across the change banks nothing for such a call;
 * - the turn's end withdraws every card, so only then are the calls forgotten, and the grants with them; a subagent
 *   works on past that end, so the leave it was given waits on for its call;
 * - a Stop takes back every grant waiting: a call that comes for one of them all the same, whether a turn is open or
 *   not, is refused, until the same call is given leave anew;
 * - the end of the `agy` the calls came from forgets everything.
 */

interface DesktopGrant {
  /** The tool and the exact arguments `agy` called it with (`desktopCallKey`). */
  readonly callKey: string;
  /** The `tool_use_id` Desktop knows the call by. */
  readonly toolUseId: string;
  /** `agy`'s id for the call. */
  readonly callId: string;
  /** The arguments Desktop put in place of `agy`'s; none when it changed nothing. */
  readonly input?: JsonRecord | undefined;
  /** The conversation of the subagent that made the call; none for the session's own. */
  readonly subagent: string | undefined;
}

interface DesktopGrants {
  /** Banks the leave `agy`'s call was given, unless that call was granted before or has ended. */
  bank(grant: DesktopGrant): void;
  /** The one grant waiting for exactly this call; several waiting are dropped unused. */
  take(callKey: string): DesktopGrant | undefined;
  /** Whether a Stop took back the leave of this call; each leave taken back answers for one call. */
  takeStopped(callKey: string): boolean;
  /** `agy`'s call `callId` ended: a grant it never used is retired with it, and it is granted nothing later. */
  retireCall(callId: string): void;
  /** Every call the subagent made is over: a grant none of them used is retired. */
  retireSubagent(subagent: string): void;
  /** A change inside the turn: no grant waits any more, and the calls granted or ended stay closed. */
  drop(): void;
  /** The turn ended, its cards withdrawn with it: only a subagent's grant waits on, and no call is remembered. */
  endTurn(): void;
  /** The person pressed Stop: every grant waiting is taken back, and no call is remembered as granted or ended. */
  stop(): void;
  /** The `agy` the calls came from is gone: no grant waits, and no call is remembered. */
  clear(): void;
}

/** What ties an MCP call to the leave its caller was given: the tool as its card names it, and its arguments. */
function desktopCallKey(tool: string, input: JsonRecord): string {
  return `${tool} ${permissionInputKey(input)}`;
}

/** A session's grants, empty. */
function createDesktopGrants(): DesktopGrants {
  let waiting: readonly DesktopGrant[] = [];
  /** The grants a Stop took back whose calls have not come. */
  let stopped: readonly DesktopGrant[] = [];
  /** The calls that can be granted nothing more: each was granted once, or ended. */
  const closedCalls = new Set<string>();
  const keepOnly = (isKept: (grant: DesktopGrant) => boolean): void => {
    waiting = waiting.filter(isKept);
    stopped = stopped.filter(isKept);
  };
  return {
    bank: (grant: DesktopGrant): void => {
      if (closedCalls.has(grant.callId)) {
        return;
      }
      closedCalls.add(grant.callId);
      stopped = stopped.filter(({ callKey }) => callKey !== grant.callKey);
      waiting = [...waiting, grant];
    },
    take: (callKey: string): DesktopGrant | undefined => {
      const matching = waiting.filter((grant) => grant.callKey === callKey);
      waiting = waiting.filter((grant) => grant.callKey !== callKey);
      if (matching.length !== 1) {
        return undefined;
      }
      return matching[0];
    },
    takeStopped: (callKey: string): boolean => {
      const taken = stopped.find((grant) => grant.callKey === callKey);
      stopped = stopped.filter((grant) => grant !== taken);
      return taken !== undefined;
    },
    retireCall: (callId: string): void => {
      closedCalls.add(callId);
      keepOnly((grant) => grant.callId !== callId);
    },
    retireSubagent: (subagent: string): void => keepOnly((grant) => grant.subagent !== subagent),
    drop: (): void => {
      waiting = [];
    },
    endTurn: (): void => {
      waiting = waiting.filter((grant) => grant.subagent !== undefined);
      closedCalls.clear();
    },
    stop: (): void => {
      stopped = [...stopped, ...waiting];
      waiting = [];
      closedCalls.clear();
    },
    clear: (): void => {
      waiting = [];
      stopped = [];
      closedCalls.clear();
    },
  };
}

export type { DesktopGrants };
export { createDesktopGrants, desktopCallKey };
