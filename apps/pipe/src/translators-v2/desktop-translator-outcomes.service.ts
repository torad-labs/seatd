import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { unsupportedReplyOf } from "../acp/acp-desktop-commands.policy.ts";
import { isSessionRequest } from "../acp/acp-record-actions.policy.ts";
import type { DesktopHost, PendingControl } from "./desktop-translator.types.ts";
import { controlErrorFrame, controlOkFrame } from "./desktop-translator-replies.policy.ts";
import { unrunMessageFrame } from "./desktop-translator-turn.policy.ts";
import { unrunMessage } from "./desktop-translator-turns.service.ts";
import { framedWire, refusalOf } from "./translator-wire.policy.ts";

/* What became of what Desktop asked or sent, told to it once: whatever got no further is said to have not. */

/** A `/clear` that will not happen ends as any message no turn ran, and so does each that joined it. */
function refusedClear(host: DesktopHost, error: string): string[] {
  const { pendingClear } = host;
  if (pendingClear === undefined) {
    return [];
  }
  host.pendingClear = undefined;
  return [pendingClear, ...host.joinedClears.splice(0)].map(({ uuid }) =>
    unrunMessageFrame(host.sessionId, { uuid, error }, { uuid: host.nextUuid() }),
  );
}

/** Everything Desktop asked that has no answer yet is answered, as nobody will answer it later. */
function refusePendingControls(host: DesktopHost, error: string): string[] {
  const frames: string[] = [];
  for (const { requestId, subtype } of host.pendingControls.values()) {
    if (subtype !== "clear") {
      frames.push(controlErrorFrame(requestId, error));
    }
  }
  host.pendingControls.clear();
  return [...frames, ...refusedClear(host, error)];
}

/** Takes in a setting that is now in force. What Desktop is told of it. */
function settled(host: DesktopHost, { subtype, requestedValue }: PendingControl): Fields {
  // A session with its own readback tells what it actually holds, not what was asked for.
  if (requestedValue === undefined || host.context?.catalog.facts.sessionReply !== undefined) {
    return {};
  }
  switch (subtype) {
    case "set_model":
      host.model = requestedValue;
      return { model: requestedValue };
    case "set_effort":
      host.effort = requestedValue;
      return { effortLevel: requestedValue };
    case "set_mode":
      host.permissionMode = requestedValue;
      return {};
    default:
      return {};
  }
}

function handleDesktopControlOutcome(
  host: DesktopHost,
  receipt: Pick<ActionReceipt, "id" | "outcome" | "reason" | "detail" | "failure">,
  name?: string,
): string[] {
  const error = refusalOf(receipt);
  const canBeInput = name === "input" || !host.hasAction("interrupt_session");
  if (canBeInput && receipt.outcome === "refused" && host.messages.get(receipt.id) !== undefined) {
    return unrunMessage(host, receipt.id, error);
  }
  const pending = host.pendingControls.get(receipt.id);
  if (pending === undefined || (receipt.outcome !== "applied" && receipt.outcome !== "refused")) {
    return [];
  }
  // Applied here means the request was delivered. Its answer follows as a sessionReply.
  if (receipt.outcome === "applied" && isSessionRequest(pending.subtype)) {
    return [];
  }
  host.pendingControls.delete(receipt.id);
  const isFailed = receipt.outcome === "refused";
  if (pending.subtype === "clear") {
    if (isFailed) {
      return refusedClear(host, error);
    }
    return [];
  }
  if (isFailed && pending.isUnsupported === true) {
    return [framedWire(unsupportedReplyOf(pending.requestId, error))];
  }
  if (isFailed) {
    return [controlErrorFrame(pending.requestId, error)];
  }
  return [controlOkFrame(pending.requestId, settled(host, pending))];
}

export { handleDesktopControlOutcome, refusedClear, refusePendingControls };
