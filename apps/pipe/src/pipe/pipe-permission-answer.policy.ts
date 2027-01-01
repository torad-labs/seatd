import type { PipeAnswerPermissionCommand, PipeControlOutcome } from "@seatd/protocol/pipe-control-wire";
import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { PendingQuestion } from "./pipe-questions.policy.ts";

/*
 * Which of a program's open requests to use a tool an answer from outside Desktop is for, and the `control_response`
 * that allows or denies it as Desktop would have. An answer names the request, its tool call and the fingerprint of
 * that call: it is for the request that is open under all three, and for nothing when one of them differs. A request
 * that names no tool call has none to be named by, so nothing from outside Desktop answers it.
 */

const DEFAULT_DENY_MESSAGE = "Permission denied";

/** A request to use a tool, with the fingerprint of the call it showed (`claude-call-fingerprint.policy.ts`). */
interface PendingPermission extends PendingQuestion {
  readonly fingerprint: string;
}

function unanswered(command: PipeAnswerPermissionCommand, reason: string): PipeControlOutcome {
  return { id: command.id, ok: false, errorKind: "not-pending", reason };
}

function selectPermission(
  open: ReadonlyMap<string, PendingPermission>,
  command: PipeAnswerPermissionCommand,
):
  | { readonly ok: true; readonly match: PendingPermission }
  | { readonly ok: false; readonly outcome: PipeControlOutcome } {
  const match = open.get(command.requestId);
  if (match === undefined) {
    const reason = `no request to use a tool is pending under request id "${command.requestId}"`;
    return { ok: false, outcome: unanswered(command, reason) };
  }
  if (match.toolUseId !== command.toolUseId) {
    const reason = `request "${command.requestId}" is pending for another tool call than "${command.toolUseId}"`;
    return { ok: false, outcome: unanswered(command, reason) };
  }
  if (match.fingerprint !== command.fingerprint) {
    const reason = `request "${command.requestId}" is pending for a call whose fingerprint differs from the answer's`;
    return { ok: false, outcome: unanswered(command, reason) };
  }
  return { ok: true, match };
}

function permissionLineOf(match: PendingPermission, command: PipeAnswerPermissionCommand): string {
  const call = wireObject([["toolUseID", match.toolUseId]]);
  let response: JsonRecord = { behavior: "allow", updatedInput: match.input, ...call };
  if (command.decision === "deny") {
    response = { behavior: "deny", message: command.message ?? DEFAULT_DENY_MESSAGE, ...call };
  }
  return JSON.stringify({
    type: "control_response",
    response: { subtype: "success", ...wireObject([["request_id", match.requestId]]), response },
  });
}

export type { PendingPermission };
export { permissionLineOf, selectPermission };
