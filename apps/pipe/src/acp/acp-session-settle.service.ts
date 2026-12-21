import type { JsonRecord } from "./acp.types.ts";
import { permissionOutcomeOf, pickPermissionOption } from "./acp-control.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { PendingPermission } from "./acp-session-state.types.ts";
import { changeDecision, permissionDecision } from "./acp-start-session-approval.service.ts";

/*
 * Desktop's answer to one pending permission card: the place-and-change approvals settle through their own cards, a
 * place card banks its one-time approval only for the exact arguments the person approved, and anything else answers
 * the agent's permission request by its options.
 */

function settleToolPermission(
  state: AcpSessionState,
  pending: Exclude<PendingPermission, { readonly kind: "elicitation" }>,
  response: JsonRecord,
): void {
  if (pending.kind === "place") {
    pending.resolve(permissionDecision(response, pending));
    return;
  }
  if (pending.kind === "change") {
    pending.resolve(changeDecision(response, pending));
    return;
  }
  const decision = permissionDecision(response, pending);
  let choice: "allow" | "reject" = "reject";
  const isDenied =
    (pending.placeKey !== undefined && state.launchRules?.isDenied === true) ||
    pending.isDeniedNow?.() === true;
  if (decision === true && !isDenied) {
    choice = "allow";
  }
  const picked = pickPermissionOption(pending.options, choice);
  if (state.isTurnRunning && choice === "allow" && picked !== undefined && pending.placeKey !== undefined) {
    state.approvedSessionPlaces.add(pending.placeKey);
  }
  if (choice === "allow" && picked !== undefined) {
    // `agy` is told it may run the call: from here the command may be running, whatever more is heard of it.
    state.live?.drawer.noteLeaveGiven(pending.toolUseId);
  } else {
    state.live?.drawer.noteLeaveRefused(pending.toolUseId);
  }
  state.live?.connection.respond(pending.agyRequestId, permissionOutcomeOf(picked));
}

export { settleToolPermission };
